import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseCommand, type Config } from "../src/config.ts";
import type { JobView } from "../src/jobs.ts";
import { createLogger } from "../src/logger.ts";

export const ENTRY = new URL("../src/index.ts", import.meta.url).pathname;
export const silent = createLogger("error", () => {});

export function tempDir(): { path: string; remove: () => void } {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "ffmpeg-mcp-test-")));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

export function config(root: string, env: Record<string, string> = {}): Config {
  const command = parseCommand([root], { FFMPEG_MCP_MIN_FREE_BYTES: "0", ...env });
  if (command.kind !== "serve") throw new Error("expected a serve command");
  return command.config;
}

export function ffmpeg(...args: string[]): void {
  execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

/** A test pattern, with a sine tone unless audio is off. */
export function makeVideo(
  path: string,
  { duration = 3, size = "320x240", rate = 25, audio = true, extra = [] as string[] } = {},
): void {
  ffmpeg(
    "-f", "lavfi", "-i", `testsrc=d=${duration}:s=${size}:r=${rate}`,
    ...(audio ? ["-f", "lavfi", "-i", `sine=frequency=440:d=${duration}`, "-c:a", "aac"] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", ...extra, path,
  );
}

export function stagedFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.startsWith(".ffmpeg-mcp-"));
}

export async function connectStdio(
  args: string[],
  env: Record<string, string> = {},
  mode: "auto" | "legacy" = "auto",
): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode } });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY, ...args],
      env: {
        PATH: process.env.PATH ?? "",
        FFMPEG_MCP_MIN_FREE_BYTES: "0",
        FFMPEG_MCP_SYNC_WAIT_SECONDS: "60",
        FFMPEG_MCP_LOG_LEVEL: "error",
        ...env,
      },
      stderr: "inherit",
    }),
  );
  return client;
}

export type Content = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Content;
  return {
    isError: result.isError === true,
    text: content.map((block) => block.text ?? "").join("\n"),
    content,
    data: result.structuredContent as Record<string, unknown> | undefined,
  };
}

/** Calls a tool and returns its job, failing unless the job completed. */
export async function complete(client: Client, name: string, args: Record<string, unknown>): Promise<JobView> {
  const result = await call(client, name, args);
  const job = result.data as unknown as JobView | undefined;
  if (result.isError || job?.status !== "completed") throw new Error(`${name} did not complete: ${result.text}`);
  return job;
}
