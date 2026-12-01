import { readFileSync, realpathSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { LOG_LEVELS, type LogLevel } from "./logger.ts";

export interface Config {
  transport: "stdio" | "http";
  /** Canonical read/write roots. The first one anchors relative paths. */
  roots: string[];
  /** Canonical roots that may be read but never written. */
  readOnlyRoots: string[];
  ffmpegPath: string;
  ffprobePath: string;
  maxConcurrentJobs: number;
  maxQueuedJobs: number;
  jobTimeoutMs: number;
  jobRetentionMs: number;
  syncWaitMs: number;
  maxInputBytes: number;
  maxOutputBytes: number;
  minFreeBytes: number;
  threads: number;
  allowOverwrite: boolean;
  logLevel: LogLevel;
  http: {
    host: string;
    port: number;
    tokens: string[];
    allowedHosts: string[];
    allowedOrigins: string[];
  };
}

export class ConfigError extends Error {}

export type Command = { kind: "help" } | { kind: "version" } | { kind: "serve" | "check"; config: Config };

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const GIB = 1024 ** 3;

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host);
}

function list(value: string | undefined, separator = ","): string[] {
  return (value ?? "")
    .split(separator)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function boolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new ConfigError(`${name} must be true or false`);
}

function directory(path: string, label: string): string {
  if (!isAbsolute(path)) throw new ConfigError(`${label} must be an absolute path: ${path}`);
  let real: string;
  try {
    real = realpathSync(resolve(path));
  } catch {
    throw new ConfigError(`${label} does not exist or is not accessible: ${path}`);
  }
  if (!statSync(real).isDirectory()) throw new ConfigError(`${label} is not a directory: ${path}`);
  if (real === resolve(real, "..")) throw new ConfigError(`${label} must not be a filesystem root: ${path}`);
  return real;
}

function loadTokens(env: NodeJS.ProcessEnv): string[] {
  const tokens = list(env.FFMPEG_MCP_AUTH_TOKENS);
  const file = env.FFMPEG_MCP_AUTH_TOKENS_FILE?.trim();
  if (file) {
    try {
      tokens.push(...list(readFileSync(file, "utf8"), "\n"));
    } catch {
      throw new ConfigError("FFMPEG_MCP_AUTH_TOKENS_FILE could not be read");
    }
    if (tokens.length === 0) throw new ConfigError("FFMPEG_MCP_AUTH_TOKENS_FILE contains no tokens");
  }
  if (tokens.some((token) => token.length < 32 || !/^[\x21-\x7e]+$/.test(token))) {
    throw new ConfigError("Every auth token must be at least 32 printable ASCII characters without spaces");
  }
  return tokens;
}

export function parseCommand(argv: string[], env: NodeJS.ProcessEnv): Command {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        transport: { type: "string" },
        host: { type: "string" },
        port: { type: "string" },
        "read-only": { type: "string", multiple: true },
        check: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };

  const transport = values.transport ?? (env.FFMPEG_MCP_TRANSPORT?.trim() || "stdio");
  if (transport !== "stdio" && transport !== "http") throw new ConfigError("transport must be stdio or http");

  const rootPaths = positionals.length > 0 ? positionals : list(env.FFMPEG_MCP_ALLOWED_DIRS, delimiter);
  if (rootPaths.length === 0) {
    throw new ConfigError("No media directory configured. Pass one as an argument or set FFMPEG_MCP_ALLOWED_DIRS");
  }
  const readOnlyPaths = values["read-only"] ?? list(env.FFMPEG_MCP_READ_ONLY_DIRS, delimiter);

  const logLevel = (env.FFMPEG_MCP_LOG_LEVEL?.trim() || "info") as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new ConfigError(`FFMPEG_MCP_LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}`);
  }

  const host = values.host ?? (env.FFMPEG_MCP_HOST?.trim() || "127.0.0.1");
  const port = integer(
    { FFMPEG_MCP_PORT: values.port ?? env.FFMPEG_MCP_PORT },
    "FFMPEG_MCP_PORT",
    3000,
    0,
    65535,
  );
  const tokens = transport === "http" ? loadTokens(env) : [];
  const allowedHosts = list(env.FFMPEG_MCP_ALLOWED_HOSTS);
  const allowedOrigins = list(env.FFMPEG_MCP_ALLOWED_ORIGINS);
  if ([...allowedHosts, ...allowedOrigins].some((name) => name.includes("/") || name.includes("*"))) {
    throw new ConfigError("Allowed hosts and origins must be bare hostnames, without a scheme, path or wildcard");
  }
  if (transport === "http" && !isLoopback(host)) {
    if (tokens.length === 0) {
      throw new ConfigError("An auth token is required when HTTP listens on a non-loopback address");
    }
    if (allowedHosts.length === 0) {
      throw new ConfigError("FFMPEG_MCP_ALLOWED_HOSTS is required when HTTP listens on a non-loopback address");
    }
  }

  return {
    kind: values.check ? "check" : "serve",
    config: {
      transport,
      roots: [...new Set(rootPaths.map((path) => directory(path, "Media directory")))],
      readOnlyRoots: [...new Set(readOnlyPaths.map((path) => directory(path, "Read-only directory")))],
      ffmpegPath: env.FFMPEG_PATH?.trim() || "ffmpeg",
      ffprobePath: env.FFPROBE_PATH?.trim() || "ffprobe",
      maxConcurrentJobs: integer(
        env,
        "FFMPEG_MCP_MAX_CONCURRENT_JOBS",
        Math.min(2, availableParallelism()),
        1,
        64,
      ),
      maxQueuedJobs: integer(env, "FFMPEG_MCP_MAX_QUEUED_JOBS", 20, 0, 1000),
      jobTimeoutMs: integer(env, "FFMPEG_MCP_JOB_TIMEOUT_SECONDS", 3600, 1, 86_400) * 1000,
      jobRetentionMs: integer(env, "FFMPEG_MCP_JOB_RETENTION_SECONDS", 3600, 1, 604_800) * 1000,
      syncWaitMs: integer(env, "FFMPEG_MCP_SYNC_WAIT_SECONDS", 20, 0, 300) * 1000,
      maxInputBytes: integer(env, "FFMPEG_MCP_MAX_INPUT_BYTES", 20 * GIB, 1, Number.MAX_SAFE_INTEGER),
      maxOutputBytes: integer(env, "FFMPEG_MCP_MAX_OUTPUT_BYTES", 10 * GIB, 1, Number.MAX_SAFE_INTEGER),
      minFreeBytes: integer(env, "FFMPEG_MCP_MIN_FREE_BYTES", GIB / 2, 0, Number.MAX_SAFE_INTEGER),
      threads: integer(env, "FFMPEG_MCP_THREADS", 0, 0, 256),
      allowOverwrite: boolean(env, "FFMPEG_MCP_ALLOW_OVERWRITE", false),
      logLevel,
      http: { host, port, tokens, allowedHosts, allowedOrigins },
    },
  };
}

export const HELP = `ffmpeg-media-mcp - FFmpeg MCP server

Usage:
  ffmpeg-media-mcp [options] <media-directory> [more-directories...]

Options:
  --transport <stdio|http>  Transport (default: stdio)
  --host <address>          HTTP bind address (default: 127.0.0.1)
  --port <number>           HTTP port (default: 3000)
  --read-only <directory>   Extra directory that can only be read (repeatable)
  --check                   Check the configuration and FFmpeg, then exit
  -h, --help                Show this help
  -v, --version             Show the version

Settings can also come from FFMPEG_MCP_* environment variables. See the README.
`;
