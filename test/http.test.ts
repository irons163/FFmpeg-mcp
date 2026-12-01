import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { call, ENTRY, makeVideo, stagedFiles, tempDir } from "./helpers.ts";

const OLD_TOKEN = "old-".padEnd(40, "a");
const NEW_TOKEN = "new-".padEnd(40, "b");
const dir = tempDir();
let child: ChildProcess;
let port: number;

function send(
  path: string,
  { method = "GET", headers = {}, body = "" }: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function connect(token: string, mode: "auto" | "legacy" = "auto"): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

before(async () => {
  makeVideo(join(dir.path, "main.mp4"), { duration: 1 });
  makeVideo(join(dir.path, "long.mp4"), { duration: 120, size: "1280x720" });
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  port = (probe.address() as AddressInfo).port;
  probe.close();
  await once(probe, "close");

  child = spawn(process.execPath, [ENTRY, "--transport", "http", "--port", String(port), dir.path], {
    env: {
      PATH: process.env.PATH,
      FFMPEG_MCP_AUTH_TOKENS: `${OLD_TOKEN},${NEW_TOKEN}`,
      FFMPEG_MCP_MIN_FREE_BYTES: "0",
      FFMPEG_MCP_LOG_LEVEL: "error",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    const ready = await send("/readyz").catch(() => undefined);
    if (ready?.status === 200) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the server did not start");
});

after(() => {
  child.kill("SIGKILL");
  dir.remove();
});

test("health checks are public and reveal nothing", async () => {
  assert.equal((await send("/healthz")).body, '{"status":"ok"}');
  assert.equal((await send("/nope")).status, 404);
});

test("requires a valid token", async () => {
  for (const authorization of ["", "Bearer wrong", `Basic ${OLD_TOKEN}`, `Bearer ${OLD_TOKEN}x`]) {
    const response = await send("/mcp", { method: "POST", headers: authorization ? { authorization } : {} });
    assert.equal(response.status, 401, authorization);
    assert.match(String(response.headers["www-authenticate"]), /^Bearer/);
  }
});

test("rejects unknown Host and Origin headers", async () => {
  const authorization = `Bearer ${OLD_TOKEN}`;
  const host = await send("/mcp", { method: "POST", headers: { authorization, host: "evil.example" } });
  assert.equal(host.status, 403);
  const origin = await send("/mcp", {
    method: "POST", headers: { authorization, origin: "https://evil.example" },
  });
  assert.equal(origin.status, 403);
});

test("rejects large request bodies", async () => {
  const response = await send("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${OLD_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ padding: "x".repeat(1024 * 1024 + 1) }),
  });
  assert.equal(response.status, 413);
});

test("serves both protocol generations, and any configured token works", async () => {
  for (const [token, mode, version] of [
    [OLD_TOKEN, "auto", /^2026/],
    [NEW_TOKEN, "legacy", /^2025/],
  ] as const) {
    const client = await connect(token, mode);
    assert.match(client.getNegotiatedProtocolVersion() ?? "", version);
    const result = await call(client, "probe_media", { input_path: "main.mp4" });
    assert.equal(result.isError, false);
    await client.close();
  }
});

test("jobs outlive a connection, and SIGTERM cleans up", async () => {
  const first = await connect(OLD_TOKEN);
  const started = await call(first, "convert_media", {
    input_path: "long.mp4", video_codec: "h265", quality: "high", output_path: "slow.mp4", wait_seconds: 1,
  });
  assert.equal(started.data?.status, "running");
  await first.close();

  const second = await connect(NEW_TOKEN);
  const status = await call(second, "job_status", { job_id: started.data?.job_id, wait_seconds: 0 });
  assert.equal(status.data?.status, "running");
  await second.close();

  const exited = once(child, "exit");
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(stagedFiles(dir.path), []);
});
