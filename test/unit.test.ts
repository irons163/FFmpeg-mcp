import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { ConfigError, parseCommand } from "../src/config.ts";
import { MediaError } from "../src/errors.ts";
import { JobManager, Limiter } from "../src/jobs.ts";
import { PathPolicy } from "../src/paths.ts";
import { run } from "../src/process.ts";
import { enableBetween, num } from "../src/tools/shared.ts";
import { config, silent, stagedFiles, tempDir } from "./helpers.ts";

const code = (expected: string) => (error: unknown) => error instanceof MediaError && error.code === expected;
const never = new AbortController().signal;
const TOKEN = "t".repeat(32);

describe("config", () => {
  const dir = tempDir();
  after(dir.remove);
  const http = (env: Record<string, string>) => () =>
    parseCommand(["--transport", "http", "--host", "0.0.0.0", dir.path], env);

  test("needs a valid directory", () => {
    assert.throws(() => parseCommand([], {}), ConfigError);
    assert.throws(() => parseCommand(["relative"], {}), ConfigError);
    assert.throws(() => parseCommand([join(dir.path, "missing")], {}), ConfigError);
    assert.throws(() => parseCommand(["/"], {}), /filesystem root/);
  });

  test("a public HTTP address needs a strong token and a host list", () => {
    assert.throws(http({}), /auth token/);
    assert.throws(http({ FFMPEG_MCP_AUTH_TOKENS: "short" }), /32/);
    assert.throws(http({ FFMPEG_MCP_AUTH_TOKENS: TOKEN }), /ALLOWED_HOSTS/);
    assert.doesNotThrow(http({ FFMPEG_MCP_AUTH_TOKENS: TOKEN, FFMPEG_MCP_ALLOWED_HOSTS: "media.example.com" }));
  });

  test("reads tokens from a file", () => {
    const file = join(dir.path, "tokens");
    writeFileSync(file, `${TOKEN}\n${TOKEN}2\n`);
    const command = parseCommand(["--transport", "http", dir.path], { FFMPEG_MCP_AUTH_TOKENS_FILE: file });
    assert.ok(command.kind === "serve");
    assert.deepEqual(command.config.http.tokens, [TOKEN, `${TOKEN}2`]);
    writeFileSync(file, "\n");
    assert.throws(
      () => parseCommand(["--transport", "http", dir.path], { FFMPEG_MCP_AUTH_TOKENS_FILE: file }),
      /no tokens/,
    );
  });

  test("rejects invalid values", () => {
    assert.throws(() => config(dir.path, { FFMPEG_MCP_MAX_CONCURRENT_JOBS: "0" }), ConfigError);
    assert.throws(() => config(dir.path, { FFMPEG_MCP_ALLOW_OVERWRITE: "maybe" }), ConfigError);
    assert.throws(() => config(dir.path, { FFMPEG_MCP_LOG_LEVEL: "loud" }), ConfigError);
    assert.throws(() => parseCommand(["--nope", dir.path], {}), ConfigError);
  });
});

describe("paths", () => {
  const dir = tempDir();
  const root = join(dir.path, "root");
  const outside = join(dir.path, "root-other");
  const readOnly = join(root, "originals");
  let paths: PathPolicy;
  let overwriting: PathPolicy;

  before(() => {
    for (const path of [root, outside, readOnly]) mkdirSync(path);
    writeFileSync(join(root, "in.mp4"), "data");
    writeFileSync(join(root, "empty.mp4"), "");
    writeFileSync(join(outside, "secret.mp4"), "data");
    symlinkSync(join(outside, "secret.mp4"), join(root, "link.mp4"));
    symlinkSync(outside, join(root, "linked-dir"));
    const base = { ...config(root), readOnlyRoots: [readOnly] };
    paths = new PathPolicy(base);
    overwriting = new PathPolicy({ ...base, allowOverwrite: true });
  });
  after(dir.remove);

  test("accepts files inside a root", async () => {
    assert.equal(await paths.input("in.mp4"), join(root, "in.mp4"));
    assert.equal(await paths.input(join(root, "in.mp4")), join(root, "in.mp4"));
  });

  test("blocks traversal, sibling prefixes and symlinks", async () => {
    for (const path of [
      "../root-other/secret.mp4", join(outside, "secret.mp4"), "link.mp4", "linked-dir/secret.mp4", "/etc/passwd",
    ]) {
      await assert.rejects(paths.input(path), code("ACCESS_DENIED"), path);
    }
  });

  test("doesn't reveal whether outside files exist", async () => {
    await assert.rejects(paths.input(join(outside, "missing.mp4")), code("ACCESS_DENIED"));
    await assert.rejects(paths.input("missing.mp4"), code("NOT_FOUND"));
  });

  test("rejects odd input", async () => {
    for (const path of ["a\0b", "frame%03d.png", "frame%d.png", "", "empty.mp4", "."]) {
      await assert.rejects(paths.input(path), code("INVALID_ARGUMENT"), JSON.stringify(path));
    }
    await assert.rejects(paths.input("in.mp4", 1), code("LIMIT_EXCEEDED"));
  });

  test("restricts where output can go", async () => {
    const output = (path: string) => paths.output(path, ["mp4"], false, []);
    assert.equal((await output("new.mp4")).path, join(root, "new.mp4"));
    await assert.rejects(output("new.sh"), code("INVALID_ARGUMENT"));
    await assert.rejects(output(".hidden.mp4"), code("INVALID_ARGUMENT"));
    await assert.rejects(output("linked-dir/new.mp4"), code("ACCESS_DENIED"));
    await assert.rejects(output("originals/new.mp4"), code("ACCESS_DENIED"));
    await assert.rejects(output("missing/new.mp4"), code("NOT_FOUND"));
    await assert.rejects(output("in.mp4"), code("ALREADY_EXISTS"));
    await assert.rejects(output("link.mp4"), code("INVALID_ARGUMENT"));
  });

  test("never overwrites an input, even through a hard link", async () => {
    await assert.rejects(paths.output("in.mp4", ["mp4"], true, []), code("ACCESS_DENIED"));
    const input = join(root, "in.mp4");
    linkSync(input, join(root, "hard.mp4"));
    await assert.rejects(overwriting.output("hard.mp4", ["mp4"], true, [input]), code("INVALID_ARGUMENT"));
    assert.ok(await overwriting.output("in.mp4", ["mp4"], true, []));
  });

  test("publishing doesn't replace a file that appeared meanwhile", async () => {
    const target = await paths.output("race.mp4", ["mp4"], false, []);
    writeFileSync(target.staged, "ours");
    writeFileSync(target.path, "theirs");
    await assert.rejects(paths.publish(target), code("ALREADY_EXISTS"));
    assert.equal(readFileSync(target.path, "utf8"), "theirs");

    const free = await paths.output("free.mp4", ["mp4"], false, []);
    writeFileSync(free.staged, "ours");
    await paths.publish(free);
    assert.equal(readFileSync(free.path, "utf8"), "ours");
    assert.equal(stagedFiles(root).length, 1);
  });

  test("enforces output size and free space", async () => {
    const small = new PathPolicy({ ...config(root), maxOutputBytes: 1 });
    await assert.rejects(small.assertWithinLimits(join(root, "in.mp4")), code("LIMIT_EXCEEDED"));
    const full = new PathPolicy({ ...config(root), minFreeBytes: Number.MAX_SAFE_INTEGER });
    await assert.rejects(full.output("x.mp4", ["mp4"], false, []), code("LIMIT_EXCEEDED"));
  });
});

describe("process", () => {
  const node = (script: string, options: Partial<Parameters<typeof run>[2]> = {}) =>
    run(process.execPath, ["-e", script], { signal: never, ...options });

  test("returns the exit code and output", async () => {
    const result = await node("console.log('out'); console.error('err'); process.exitCode = 3");
    assert.equal(result.code, 3);
    assert.equal(result.stdout.toString(), "out\n");
    assert.equal(result.stderr, "err\n");
  });

  test("doesn't pass server secrets to child processes", async () => {
    process.env.FFMPEG_MCP_AUTH_TOKENS = TOKEN;
    try {
      const result = await node("console.log(JSON.stringify(process.env))");
      assert.ok(!result.stdout.toString().includes(TOKEN));
    } finally {
      delete process.env.FFMPEG_MCP_AUTH_TOKENS;
    }
  });

  test("kills a process that ignores SIGTERM", async () => {
    const controller = new AbortController();
    const running = node("process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)", {
      signal: controller.signal,
      onStdoutLine: () => controller.abort(new MediaError("CANCELLED", "stop")),
    });
    await assert.rejects(running, code("CANCELLED"));
  });

  test("limits output, and stops when the watcher fails", async () => {
    await assert.rejects(
      node("setInterval(() => console.log('x'.repeat(1000)), 1)", { maxStdoutBytes: 5000 }),
      code("LIMIT_EXCEEDED"),
    );
    const watch = async () => {
      throw new MediaError("LIMIT_EXCEEDED", "too big");
    };
    await assert.rejects(node("setInterval(() => {}, 1000)", { watch }), code("LIMIT_EXCEEDED"));
  });

  test("reports a missing binary", async () => {
    await assert.rejects(run("/nonexistent/ffmpeg", [], { signal: never }), code("UNSUPPORTED"));
  });
});

describe("jobs", () => {
  const settings = { maxConcurrentJobs: 1, maxQueuedJobs: 1, jobTimeoutMs: 60_000, jobRetentionMs: 60_000 };
  const blocked = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  const spec = (output?: string) => ({
    tool: "test",
    output,
    run: ({ signal }: { signal: AbortSignal }) => blocked(signal),
  });

  test("limits the queue, and cancels queued and running jobs", async () => {
    const jobs = new JobManager(settings, silent);
    const first = jobs.submit(spec("/a"));
    assert.throws(() => jobs.submit(spec("/A")), code("ALREADY_EXISTS"));
    const second = jobs.submit(spec("/b"));
    assert.equal(second.status, "queued");
    assert.throws(() => jobs.submit(spec("/c")), code("QUEUE_FULL"));

    jobs.cancel(second.job_id);
    assert.equal(jobs.get(second.job_id).status, "cancelled");
    const third = jobs.submit(spec("/b"));
    jobs.cancel(first.job_id);
    assert.equal((await jobs.wait(first.job_id, 5000, never)).status, "cancelled");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(jobs.get(third.job_id).status, "running");

    await jobs.shutdown();
    assert.equal(jobs.get(third.job_id).status, "cancelled");
    assert.throws(() => jobs.submit(spec()), code("SHUTTING_DOWN"));
  });

  test("times out", async () => {
    const jobs = new JobManager({ ...settings, jobTimeoutMs: 20 }, silent);
    const view = await jobs.wait(jobs.submit(spec()).job_id, 5000, never);
    assert.equal(view.status, "failed");
    assert.equal(view.error?.code, "TIMEOUT");
    await jobs.shutdown();
  });

  test("hides unexpected errors, and progress only goes up", async () => {
    const jobs = new JobManager(settings, silent);
    const seen: number[] = [];
    const job = jobs.submit({
      tool: "test",
      run: async ({ progress }) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        for (const value of [0.1, 0.5, 0.2, 1]) progress(value);
        throw new Error("secret detail");
      },
    });
    const view = await jobs.wait(job.job_id, 5000, never, (update) => seen.push(update.progress_percent));
    assert.deepEqual(seen, [10, 50, 99]);
    assert.equal(view.error?.code, "INTERNAL");
    assert.ok(!view.error?.message.includes("secret"));
    await jobs.shutdown();
  });

  test("forgets expired jobs", async () => {
    const jobs = new JobManager({ ...settings, jobRetentionMs: 1 }, silent);
    const quick = { tool: "test", run: async () => ({}) };
    const old = jobs.submit(quick);
    await jobs.wait(old.job_id, 5000, never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    jobs.submit(quick);
    assert.throws(() => jobs.get(old.job_id), code("NOT_FOUND"));
    await jobs.shutdown();
  });

  test("the limiter bounds running and waiting work", async () => {
    const limiter = new Limiter(1, 1);
    let release = (): void => {};
    const first = limiter.run(() => new Promise<void>((resolve) => (release = resolve)));
    const second = limiter.run(async () => "second");
    await assert.rejects(limiter.run(async () => {}), code("QUEUE_FULL"));
    release();
    await first;
    assert.equal(await second, "second");
    assert.equal(await limiter.run(async () => "third"), "third");
  });
});

test("filter values are formatted safely", () => {
  assert.equal(num(0.0000001), "0");
  assert.equal(num(1.5), "1.5");
  assert.equal(enableBetween(undefined, undefined), "");
  assert.equal(enableBetween(1, 2), ":enable='between(t,1,2)'");
  assert.throws(() => enableBetween(2, 1), code("INVALID_ARGUMENT"));
});
