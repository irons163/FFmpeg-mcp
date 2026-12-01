import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAudioTools } from "./tools/audio.ts";
import { registerComposeTools } from "./tools/compose.ts";
import { registerInspectTools } from "./tools/inspect.ts";
import { registerJobTools } from "./tools/jobs.ts";
import type { Services } from "./tools/shared.ts";
import { registerVideoTools } from "./tools/video.ts";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

export const NAME = manifest.name;
export const VERSION = manifest.version;

const INSTRUCTIONS = `Inspect and edit video and audio files on this server with FFmpeg.

- Files must be in the allowed directories. Call get_capabilities for the directories, then list_files to browse.
- Use probe_media before editing, and view_frames to see the picture.
- Originals are never changed. Every edit creates a new file at output_path, in a directory that already exists.
- Editing tools wait a short time. If the status is queued or running, call job_status with the job_id until it finishes.
- All times are in seconds.`;

/** Builds one MCP server. HTTP calls this for every request, so shared state lives in services. */
export function createServer(services: Services): McpServer {
  const server = new McpServer(
    { name: NAME, title: "FFmpeg", version: VERSION },
    { instructions: INSTRUCTIONS },
  );
  registerInspectTools(server, services);
  registerVideoTools(server, services);
  registerAudioTools(server, services);
  registerComposeTools(server, services);
  registerJobTools(server, services);
  return server;
}
