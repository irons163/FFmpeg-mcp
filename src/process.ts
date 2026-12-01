import { spawn } from "node:child_process";
import { MediaError } from "./errors.ts";

export interface RunOptions {
  signal: AbortSignal;
  cwd?: string | undefined;
  maxStdoutBytes?: number;
  onStdoutLine?: ((line: string) => void) | undefined;
  onStderrLine?: ((line: string) => void) | undefined;
  /** Polled while the process runs. A rejection stops the process. */
  watch?: (() => Promise<void>) | undefined;
}

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  /** The last part of stderr. */
  stderr: string;
}

const STDERR_TAIL = 64 * 1024;
const MAX_LINE = 16 * 1024;
const KILL_GRACE_MS = 3000;
const WATCH_INTERVAL_MS = 500;

/** Child processes get only what they need, so server secrets never reach FFmpeg. */
function childEnvironment(): NodeJS.ProcessEnv {
  const names = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LD_LIBRARY_PATH", "FONTCONFIG_PATH"];
  const env: NodeJS.ProcessEnv = { LC_ALL: "C", AV_LOG_FORCE_NOCOLOR: "1" };
  for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

function lineSplitter(onLine: (line: string) => void): { push: (text: string) => void; end: () => void } {
  let pending = "";
  return {
    push(text) {
      const lines = (pending + text).split(/\r\n|\n|\r/);
      pending = (lines.pop() ?? "").slice(0, MAX_LINE);
      for (const line of lines) onLine(line);
    },
    end() {
      if (pending) onLine(pending);
      pending = "";
    },
  };
}

/** Runs a binary without a shell, with bounded buffers, cancellation and SIGKILL escalation. */
export function run(binary: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  const { signal, cwd, onStdoutLine, onStderrLine, watch } = options;
  const maxStdout = options.maxStdoutBytes ?? 8 * 1024 * 1024;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const child = spawn(binary, args, {
      cwd,
      env: childEnvironment(),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let failure: unknown;
    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;
    let watching = false;
    let stdoutBytes = 0;
    let stderr = "";
    const chunks: Buffer[] = [];

    const stop = (reason: unknown): void => {
      if (stopped) return;
      stopped = true;
      failure = reason;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };
    const onAbort = (): void => stop(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });

    const watchTimer = watch
      ? setInterval(() => {
          if (watching) return;
          watching = true;
          watch()
            .catch(stop)
            .finally(() => {
              watching = false;
            });
        }, WATCH_INTERVAL_MS)
      : undefined;

    const outLines = onStdoutLine && lineSplitter(onStdoutLine);
    const errLines = onStderrLine && lineSplitter(onStderrLine);
    if (outLines) child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: Buffer | string) => {
      if (outLines) {
        outLines.push(String(chunk));
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdout) {
        stop(new MediaError("LIMIT_EXCEEDED", "The media tool produced too much output"));
        return;
      }
      chunks.push(chunk as Buffer);
    });
    child.stderr.on("data", (text: string) => {
      stderr = (stderr + text).slice(-STDERR_TAIL);
      errLines?.push(text);
    });

    const cleanup = (): void => {
      clearInterval(watchTimer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
    };
    child.on("error", (error) => {
      // A failed kill also emits "error". The process is still alive then, so wait for "close".
      if (child.pid !== undefined) return;
      cleanup();
      reject(new MediaError("UNSUPPORTED", `Could not start ${binary}: ${error.message}`));
    });
    child.on("close", (code) => {
      cleanup();
      outLines?.end();
      errLines?.end();
      if (stopped) reject(failure);
      else resolve({ code, stdout: Buffer.concat(chunks), stderr });
    });
  });
}
