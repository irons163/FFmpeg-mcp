import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod/v4";
import { AUDIO_CODECS, AUDIO_EXTENSIONS, MAX_DIMENSION, VIDEO_CODECS, VIDEO_EXTENSIONS } from "../codecs.ts";
import { MediaError } from "../errors.ts";
import { inputArgs, requireAudio, requireDuration, requireVideo } from "../ffmpeg.ts";
import {
  guard, inputPath, jobSchema, mediaSchema, num, outputFields, path, READ_ONLY, type Register, seconds, startJob,
  structured, waitSeconds, WRITES,
} from "./shared.ts";
import { measureLoudness } from "./loudness.ts";

const MAX_EVENTS = 500;
const OPTIONAL_FILTERS = ["drawtext", "subtitles", "xfade", "loudnorm"];
const ENCODERS = ["libx264", "libx265", "libvpx-vp9", "libsvtav1", "aac", "libmp3lame", "libopus", "flac"];
const CHECKS = ["silence", "black", "scenes", "loudness"] as const;

const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png"];
const imageOutput = outputFields(IMAGE_EXTENSIONS);

function imageArgs(extension: string): string[] {
  const codec =
    extension === "png"
      ? ["-c:v", "png"]
      : ["-c:v", "mjpeg", "-pix_fmt", "yuvj420p", "-strict", "unofficial", "-q:v", "2"];
  return [...codec, "-f", "image2", "-update", "1"];
}

export const registerInspectTools: Register = (server, services) => {
  const { config, ffmpeg, limiter, paths } = services;

  server.registerTool(
    "get_capabilities",
    {
      title: "Get capabilities",
      description:
        "Show the allowed directories, limits, supported formats, and which encoders and filters this FFmpeg has. " +
        "Call this first if you don't know where the media files are.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        ffmpeg_version: z.string(),
        ffprobe_version: z.string(),
        writable_directories: z.array(z.string()),
        read_only_directories: z.array(z.string()),
        video_extensions: z.array(z.string()),
        audio_extensions: z.array(z.string()),
        video_codecs: z.array(z.string()),
        audio_codecs: z.array(z.string()),
        encoders: z.record(z.string(), z.boolean()),
        filters: z.record(z.string(), z.boolean()),
        limits: z.record(z.string(), z.union([z.number(), z.boolean()])),
      }),
      annotations: READ_ONLY,
    },
    guard(services, "get_capabilities", async () => {
      const { encoders, filters, ffmpegVersion, ffprobeVersion } = ffmpeg.capabilities;
      return structured({
        ffmpeg_version: ffmpegVersion,
        ffprobe_version: ffprobeVersion,
        writable_directories: config.roots,
        read_only_directories: config.readOnlyRoots,
        video_extensions: VIDEO_EXTENSIONS,
        audio_extensions: AUDIO_EXTENSIONS,
        video_codecs: [...VIDEO_CODECS],
        audio_codecs: [...AUDIO_CODECS],
        encoders: Object.fromEntries(ENCODERS.map((name) => [name, encoders.has(name)])),
        filters: Object.fromEntries(OPTIONAL_FILTERS.map((name) => [name, filters.has(name)])),
        limits: {
          max_concurrent_jobs: config.maxConcurrentJobs,
          max_queued_jobs: config.maxQueuedJobs,
          job_timeout_seconds: config.jobTimeoutMs / 1000,
          default_wait_seconds: config.syncWaitMs / 1000,
          max_input_bytes: config.maxInputBytes,
          max_output_bytes: config.maxOutputBytes,
          overwrite_allowed: config.allowOverwrite,
        },
      });
    }),
  );

  server.registerTool(
    "list_files",
    {
      title: "List files",
      description: "List files and folders in an allowed directory. Hidden files and symbolic links are left out.",
      inputSchema: z.strictObject({
        directory: path("Directory to list. Defaults to the first allowed directory").default("."),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      outputSchema: z.object({
        directory: z.string(),
        total: z.number(),
        entries: z.array(
          z.object({
            name: z.string(),
            type: z.enum(["file", "directory"]),
            size_bytes: z.number().nullable(),
            modified_at: z.string(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    guard(services, "list_files", async ({ directory, offset, limit }) => {
      const real = await paths.directory(directory);
      const visible = (await readdir(real, { withFileTypes: true }))
        .filter((entry) => !entry.name.startsWith(".") && (entry.isFile() || entry.isDirectory()))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      const entries = await Promise.all(
        visible.slice(offset, offset + limit).map(async (entry) => {
          // The entry may have been deleted since the directory was read.
          const info = await stat(join(real, entry.name)).catch(() => undefined);
          if (!info) return undefined;
          return {
            name: entry.name,
            type: entry.isDirectory() ? ("directory" as const) : ("file" as const),
            size_bytes: entry.isDirectory() ? null : info.size,
            modified_at: info.mtime.toISOString(),
          };
        }),
      );
      return structured({
        directory: real,
        total: visible.length,
        entries: entries.filter((entry) => entry !== undefined),
      });
    }),
  );

  server.registerTool(
    "probe_media",
    {
      title: "Probe media",
      description:
        "Read a media file's format, duration, size and streams (codec, resolution, frame rate, audio channels).",
      inputSchema: z.strictObject({ input_path: inputPath }),
      outputSchema: mediaSchema,
      annotations: READ_ONLY,
    },
    guard(services, "probe_media", async ({ input_path }, context) => {
      const input = await paths.input(input_path);
      return structured(await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal)));
    }),
  );

  server.registerTool(
    "view_frames",
    {
      title: "View frames",
      description:
        "Return up to 6 video frames as images, so you can see what is in a video or check an edit. Saves nothing.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        timestamps: z
          .array(seconds("Position in seconds"))
          .min(1)
          .max(6)
          .optional()
          .describe("Positions to view. Defaults to 10%, 50% and 90% of the video"),
        width: z.number().int().min(64).max(1280).default(640).describe("Maximum image width in pixels"),
      }),
      annotations: READ_ONLY,
    },
    guard(services, "view_frames", async ({ input_path, timestamps, width }, context) => {
      const { signal } = context.mcpReq;
      const input = await paths.input(input_path);
      return limiter.run(async () => {
        const info = await ffmpeg.probe(input, signal);
        const video = requireVideo(info);
        const duration = info.duration_seconds ?? 0;
        const positions = timestamps ?? (duration > 0 ? [0.1, 0.5, 0.9].map((part) => part * duration) : [0]);
        const content: Array<
          { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
        > = [];
        for (const position of positions) {
          const image = await ffmpeg.frame(input, video.index, position, width, signal);
          content.push({ type: "text", text: `Frame at ${position.toFixed(3)} seconds:` });
          content.push({ type: "image", data: image.toString("base64"), mimeType: "image/jpeg" });
        }
        return { content };
      });
    }),
  );

  server.registerTool(
    "analyze_media",
    {
      title: "Analyze media",
      description:
        "Find silent parts, black parts, scene changes, or measure loudness (EBU R128). " +
        "Results are in data. Useful for choosing where to cut. Reads the whole file once per check.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        checks: z.array(z.enum(CHECKS)).min(1).max(CHECKS.length).describe("Which checks to run"),
        silence_threshold_db: z.number().min(-100).max(0).default(-50),
        silence_min_seconds: z.number().min(0.1).max(60).default(0.5),
        black_min_seconds: z.number().min(0.05).max(60).default(0.5),
        scene_threshold: z
          .number()
          .min(0.05)
          .max(1)
          .default(0.3)
          .describe("How different two frames must be to count as a scene change. Lower finds more"),
        wait_seconds: waitSeconds,
      }),
      outputSchema: jobSchema,
      annotations: READ_ONLY,
    },
    guard(services, "analyze_media", async (args, context) => {
      const input = await paths.input(args.input_path);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const duration = requireDuration(info);
      const checks = [...new Set(args.checks)];
      for (const check of checks) {
        if (check === "silence" || check === "loudness") requireAudio(info);
        else requireVideo(info);
      }

      return startJob(services, context, {
        tool: "analyze_media",
        wait: args.wait_seconds,
        run: async (job) => {
          const data: Record<string, unknown> = {};
          for (const [index, check] of checks.entries()) {
            const onProgress = (part: number): void => job.progress((index + part) / checks.length);
            if (check === "loudness") {
              const audio = requireAudio(info);
              data.loudness = await measureLoudness(ffmpeg, input, audio.index, {
                signal: job.signal,
                duration,
                onProgress,
              });
              continue;
            }

            const events: Array<Record<string, number>> = [];
            let total = 0;
            const add = (event: Record<string, number>): void => {
              total++;
              if (events.length < MAX_EVENTS) events.push(event);
            };
            let silenceStart: number | undefined;
            let filter: string[];
            let onLog: (line: string) => void;
            if (check === "silence") {
              filter = [
                "-map", `0:${requireAudio(info).index}`,
                "-af", `silencedetect=noise=${args.silence_threshold_db}dB:duration=${args.silence_min_seconds}`,
              ];
              onLog = (line) => {
                const start = /silence_start: (-?[\d.]+)/.exec(line);
                if (start) silenceStart = Math.max(0, Number(start[1]));
                const end = /silence_end: ([\d.]+)/.exec(line);
                if (end && silenceStart !== undefined) {
                  add({ start: silenceStart, end: Number(end[1]) });
                  silenceStart = undefined;
                }
              };
            } else if (check === "black") {
              filter = [
                "-map", `0:${requireVideo(info).index}`,
                "-vf", `blackdetect=d=${args.black_min_seconds}`,
              ];
              onLog = (line) => {
                const match = /black_start:([\d.]+) black_end:([\d.]+)/.exec(line);
                if (match) add({ start: Number(match[1]), end: Number(match[2]) });
              };
            } else {
              filter = [
                "-map", `0:${requireVideo(info).index}`,
                "-vf", `select='gt(scene,${args.scene_threshold})',showinfo`,
              ];
              onLog = (line) => {
                const match = /Parsed_showinfo.* n: *\d+ .*pts_time:([\d.]+)/.exec(line);
                if (match) add({ time: Number(match[1]) });
              };
            }
            await ffmpeg.exec([...inputArgs(input), ...filter, "-f", "null", "-"], {
              signal: job.signal,
              duration,
              onProgress,
              onLog,
            });
            // Older FFmpeg versions don't close a silence that lasts until the end of the file.
            if (silenceStart !== undefined) add({ start: silenceStart, end: duration });
            data[check] = { total, truncated: total > events.length, events };
          }
          return data;
        },
      });
    }),
  );

  server.registerTool(
    "extract_frame",
    {
      title: "Extract a frame",
      description: "Save one full-resolution video frame as a JPEG or PNG. To only look at frames, use view_frames.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        timestamp: seconds("Position in seconds").default(0),
        ...imageOutput,
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "extract_frame", async (args, context) => {
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, IMAGE_EXTENSIONS, args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const video = requireVideo(info);
      if (info.duration_seconds && args.timestamp >= info.duration_seconds) {
        throw new MediaError("INVALID_ARGUMENT", `timestamp is past the end (${info.duration_seconds} seconds)`);
      }
      return startJob(services, context, {
        tool: "extract_frame",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputArgs(input, ["-ss", num(args.timestamp)]),
              "-map", `0:${video.index}`, "-frames:v", "1", ...imageArgs(target.extension), `file:${target.staged}`,
            ],
            { signal: job.signal, output: target.staged },
          );
        },
      });
    }),
  );

  server.registerTool(
    "create_contact_sheet",
    {
      title: "Create a contact sheet",
      description: "Save a grid of evenly spaced frames as one image, for a quick overview of a whole video.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        columns: z.number().int().min(1).max(10).default(4),
        rows: z.number().int().min(1).max(10).default(4),
        tile_width: z.number().int().min(64).max(640).default(320).describe("Width of each frame in pixels"),
        ...imageOutput,
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "create_contact_sheet", async (args, context) => {
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, IMAGE_EXTENSIONS, args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const video = requireVideo(info);
      const duration = requireDuration(info);
      const tileHeight = Math.max(2, Math.round((args.tile_width * video.height) / video.width / 2) * 2);
      if (tileHeight * args.rows > MAX_DIMENSION * 2) {
        throw new MediaError("LIMIT_EXCEEDED", "The contact sheet would be too tall. Use fewer rows or smaller tiles");
      }
      const frames = args.columns * args.rows;
      return startJob(services, context, {
        tool: "create_contact_sheet",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          const filter =
            `fps=${num(frames / duration)},scale=${args.tile_width}:${tileHeight},` +
            `tile=${args.columns}x${args.rows}:padding=4:margin=4`;
          await ffmpeg.exec(
            [
              ...inputArgs(input), "-map", `0:${video.index}`, "-vf", filter, "-frames:v", "1",
              ...imageArgs(target.extension), `file:${target.staged}`,
            ],
            { signal: job.signal, output: target.staged },
          );
        },
      });
    }),
  );
};
