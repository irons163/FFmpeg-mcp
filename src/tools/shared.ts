import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { QUALITIES } from "../codecs.ts";
import type { Config } from "../config.ts";
import { MediaError } from "../errors.ts";
import type { Ffmpeg } from "../ffmpeg.ts";
import { JOB_STATUSES, type JobContext, type JobManager, type JobView, type Limiter } from "../jobs.ts";
import type { Logger } from "../logger.ts";
import type { OutputTarget, PathPolicy } from "../paths.ts";

export interface Services {
  config: Config;
  paths: PathPolicy;
  ffmpeg: Ffmpeg;
  jobs: JobManager;
  limiter: Limiter;
  logger: Logger;
}

export type Register = (server: McpServer, services: Services) => void;

const MAX_SECONDS = 360_000;
export const path = (description: string) => z.string().min(1).max(4096).describe(description);
export const seconds = (description: string) => z.number().min(0).max(MAX_SECONDS).describe(description);
export const positiveSeconds = (description: string) =>
  z.number().min(0.01).max(MAX_SECONDS).describe(description);
export const quality = z
  .enum(QUALITIES)
  .default("balanced")
  .describe("Quality and file size trade-off when re-encoding video");
export const bitrate = z.number().int().min(32).max(512).optional().describe("Audio bitrate in kbps");

export const inputPath = path("Input file: absolute, or relative to the first allowed directory");
export const waitSeconds = z
  .number()
  .min(0)
  .max(300)
  .optional()
  .describe(
    "How long to wait for the result. If the job takes longer, it continues in the background and " +
      "job_status follows it. Use 0 to return immediately. Defaults to the server setting",
  );

/** Fields shared by every tool that writes a file. */
export function outputFields(extensions: readonly string[]) {
  return {
    output_path: path(
      `New file to create, in an existing directory. Supported extensions: ${extensions.join(", ")}`,
    ),
    overwrite: z
      .boolean()
      .default(false)
      .describe("Replace an existing output file. Only works if the server allows overwriting"),
    wait_seconds: waitSeconds,
  };
}

export const streamSchema = z.object({
  index: z.number(),
  type: z.string(),
  codec: z.string().nullable(),
  duration_seconds: z.number().nullable(),
  bit_rate: z.number().nullable(),
  language: z.string().nullable(),
  width: z.number().nullable().describe("Displayed width, after rotation"),
  height: z.number().nullable().describe("Displayed height, after rotation"),
  rotation: z.number().nullable(),
  frame_rate: z.number().nullable(),
  pixel_format: z.string().nullable(),
  color_transfer: z.string().nullable(),
  sample_rate: z.number().nullable(),
  channels: z.number().nullable(),
  attached_picture: z.boolean(),
});

export const mediaSchema = z.object({
  path: z.string(),
  format: z.string(),
  duration_seconds: z.number().nullable(),
  size_bytes: z.number(),
  bit_rate: z.number().nullable(),
  streams: z.array(streamSchema),
});

export const jobSchema = z.object({
  job_id: z.string(),
  tool: z.string(),
  status: z.enum(JOB_STATUSES).describe("If queued or running, call job_status with this job_id"),
  progress_percent: z.number(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  output: mediaSchema.nullable().describe("The verified output file, once the job has completed"),
  data: z.record(z.string(), z.unknown()).nullable().describe("Extra results that depend on the tool"),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});

/** Changes nothing. */
export const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
/** Writes a file, and can replace one when overwriting is enabled. */
export const WRITES = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export function structured<T extends object>(value: T, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: { ...value },
    ...(isError && { isError: true }),
  };
}

function errorResult(services: Services, tool: string, error: unknown): CallToolResult {
  if (error instanceof MediaError) {
    services.logger.info("tool rejected", { tool, code: error.code });
    return { isError: true, content: [{ type: "text", text: `[${error.code}] ${error.message}` }] };
  }
  const reference = randomUUID();
  const detail = error instanceof Error ? error.stack : String(error);
  services.logger.error("unexpected tool error", { tool, reference, error: detail });
  return {
    isError: true,
    content: [{ type: "text", text: `[INTERNAL] Unexpected server error. Log reference: ${reference}` }],
  };
}

/** Turns thrown errors into tool errors the model can read and act on. */
export function guard<A, R>(
  services: Services,
  tool: string,
  handler: (args: A, context: ServerContext) => Promise<R>,
): (args: A, context: ServerContext) => Promise<R | (CallToolResult & { isError: true })> {
  return async (args, context) => {
    try {
      return await handler(args, context);
    } catch (error) {
      return { ...errorResult(services, tool, error), isError: true as const };
    }
  };
}

/** Waits for a job while forwarding its progress to clients that asked for it. */
export async function waitForJob(
  services: Services,
  context: ServerContext,
  id: string,
  wait: number | undefined,
): Promise<JobView> {
  const token = context.mcpReq._meta?.progressToken;
  const ms = wait === undefined ? services.config.syncWaitMs : wait * 1000;
  return services.jobs.wait(id, ms, context.mcpReq.signal, (view) => {
    if (token === undefined) return;
    context.mcpReq
      .notify({
        method: "notifications/progress",
        params: { progressToken: token, progress: view.progress_percent, total: 100, message: view.tool },
      })
      .catch((error: unknown) => {
        services.logger.debug("progress notification failed", { error: String(error) });
      });
  });
}

export function jobResult(view: JobView) {
  return structured(view, view.status === "failed" || view.status === "cancelled");
}

export interface JobRequest {
  tool: string;
  wait: number | undefined;
  target?: OutputTarget;
  /** Must write target.staged when there is a target. Returns any extra result data. */
  run: (job: JobContext) => Promise<Record<string, unknown> | void>;
}

/** Runs work as a job. An output file is checked with ffprobe before it becomes visible. */
export async function startJob(services: Services, context: ServerContext, request: JobRequest) {
  const { target } = request;
  const submitted = services.jobs.submit({
    tool: request.tool,
    output: target?.path,
    run: async (job) => {
      try {
        const data = (await request.run(job)) ?? undefined;
        if (!target) return { ...(data && { data }) };
        const info = await services.ffmpeg.probe(target.staged, job.signal);
        job.signal.throwIfAborted();
        await services.paths.publish(target);
        return { output: { ...info, path: target.path }, ...(data && { data }) };
      } finally {
        if (target) await rm(target.staged, { force: true });
      }
    },
  });
  const view = await waitForJob(services, context, submitted.job_id, request.wait);
  // A caller that gave up never learned the job_id, so nobody could follow this job.
  if (context.mcpReq.signal.aborted) services.jobs.cancel(submitted.job_id);
  return jobResult(view);
}

/** Formats a number for a filter graph, without exponent notation. */
export function num(value: number): string {
  return String(Number(value.toFixed(6)));
}

export const POSITIONS = [
  "top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right",
] as const;
export type Position = (typeof POSITIONS)[number];

export function placement(
  position: Position,
  margin: number,
  outer: { w: string; h: string },
  inner: { w: string; h: string },
): string {
  const x = position.endsWith("left")
    ? `${margin}`
    : position.endsWith("right")
      ? `${outer.w}-${inner.w}-${margin}`
      : `(${outer.w}-${inner.w})/2`;
  const y = position.startsWith("top")
    ? `${margin}`
    : position.startsWith("bottom")
      ? `${outer.h}-${inner.h}-${margin}`
      : `(${outer.h}-${inner.h})/2`;
  return `x=${x}:y=${y}`;
}

/** Filter option that limits an effect to a time range, or nothing when it always applies. */
export function enableBetween(start: number | undefined, end: number | undefined): string {
  if (start === undefined && end === undefined) return "";
  if (start !== undefined && end !== undefined && end <= start) {
    throw new MediaError("INVALID_ARGUMENT", "end_seconds must be greater than start_seconds");
  }
  return `:enable='between(t,${num(start ?? 0)},${num(end ?? MAX_SECONDS)})'`;
}
