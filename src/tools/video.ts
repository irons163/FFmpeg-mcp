import { stat } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod/v4";
import {
  AUDIO_CODECS, audioArgs, EVEN_SIZE, isVideoExtension, MAX_DIMENSION, maxChannels, MEDIA_EXTENSIONS, muxArgs,
  reencodeArgs, VIDEO_CODECS, VIDEO_EXTENSIONS, videoArgs,
} from "../codecs.ts";
import { MediaError } from "../errors.ts";
import { audioOf, inputArgs, requireAudio, requireDuration, requireVideo } from "../ffmpeg.ts";
import {
  bitrate, guard, inputPath, jobSchema, num, outputFields, positiveSeconds, quality, type Register, seconds,
  startJob, WRITES,
} from "./shared.ts";

const dimension = z.number().int().min(16).max(MAX_DIMENSION);

/** atempo only goes down to half speed, so slower speeds need a chain. */
function tempo(speed: number): string {
  return speed < 0.5 ? `atempo=0.5,atempo=${num(speed / 0.5)}` : `atempo=${num(speed)}`;
}

function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

function assertSize(width: number, height: number): void {
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new MediaError("LIMIT_EXCEEDED", `The result would be larger than ${MAX_DIMENSION} pixels on one side`);
  }
}

export const registerVideoTools: Register = (server, services) => {
  const { ffmpeg, limiter, paths } = services;

  server.registerTool(
    "convert_media",
    {
      title: "Convert video",
      description:
        "Convert a video to another container or codec. Keeps all audio tracks and drops subtitles. " +
        'Use "copy" to change the container quickly without re-encoding. For audio files, use extract_audio. ' +
        "Re-encoded video is 8-bit. HDR is not tone-mapped.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        video_codec: z
          .enum(["auto", "copy", ...VIDEO_CODECS])
          .default("auto")
          .describe("auto picks h264, or vp9 for webm"),
        audio_codec: z
          .enum(["auto", "copy", "none", ...AUDIO_CODECS])
          .default("auto")
          .describe("auto picks aac, or opus for webm. none removes the audio"),
        quality,
        crf: z
          .number().int().min(0).max(63).optional()
          .describe("Exact quality value, used instead of quality. Lower is better. h264 and h265 allow up to 51"),
        audio_bitrate_kbps: bitrate,
        ...outputFields(VIDEO_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "convert_media", async (args, context) => {
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, VIDEO_EXTENSIONS, args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const video = requireVideo(info);
      if (args.video_codec === "copy" && args.crf !== undefined) {
        throw new MediaError("INVALID_ARGUMENT", "crf has no effect when video_codec is copy");
      }
      const videoOptions =
        args.video_codec === "copy"
          ? ["-c:v", "copy"]
          : [
              "-vf", EVEN_SIZE,
              ...videoArgs(ffmpeg, target.extension, {
                codec: args.video_codec === "auto" ? undefined : args.video_codec,
                quality: args.quality,
                crf: args.crf,
              }),
            ];
      let audioOptions: string[] = [];
      if (audioOf(info) && args.audio_codec !== "none") {
        audioOptions =
          args.audio_codec === "copy"
            ? ["-map", "0:a", "-c:a", "copy"]
            : [
                "-map", "0:a",
                ...audioArgs(ffmpeg, target.extension, {
                  codec: args.audio_codec === "auto" ? undefined : args.audio_codec,
                  bitrate: args.audio_bitrate_kbps,
                  channels: maxChannels(info),
                }),
              ];
      }
      return startJob(services, context, {
        tool: "convert_media",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputArgs(input), "-map", `0:${video.index}`, ...videoOptions, ...audioOptions,
              ...muxArgs(target.extension), `file:${target.staged}`,
            ],
            {
              signal: job.signal, duration: info.duration_seconds, onProgress: job.progress, output: target.staged,
            },
          );
        },
      });
    }),
  );

  server.registerTool(
    "trim_media",
    {
      title: "Trim media",
      description:
        "Cut one section out of a video or audio file. accurate re-encodes and cuts exactly. " +
        "fast copies without quality loss, but video can only start on a keyframe, so the cut may begin earlier. " +
        "Keeps all audio tracks in video files and drops subtitles.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        start_seconds: seconds("Where the section starts").default(0),
        end_seconds: positiveSeconds("Where the section ends. Defaults to the end of the file").optional(),
        mode: z.enum(["accurate", "fast"]).default("accurate"),
        quality,
        ...outputFields(MEDIA_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "trim_media", async (args, context) => {
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, MEDIA_EXTENSIONS, args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const total = requireDuration(info);
      const end = Math.min(args.end_seconds ?? total, total);
      if (args.start_seconds >= end) {
        throw new MediaError(
          "INVALID_ARGUMENT",
          `start_seconds must be before the end of the section (the file lasts ${total} seconds)`,
        );
      }
      const duration = end - args.start_seconds;
      const isVideo = isVideoExtension(target.extension);
      const options =
        args.mode === "fast"
          ? [
              ...(isVideo
                ? ["-map", `0:${requireVideo(info).index}`, "-map", "0:a?"]
                : ["-map", `0:${requireAudio(info).index}`]),
              "-c", "copy", "-avoid_negative_ts", "make_zero",
            ]
          : [
              ...(isVideo ? ["-vf", EVEN_SIZE] : []),
              ...reencodeArgs(ffmpeg, info, target.extension, args.quality),
            ];
      return startJob(services, context, {
        tool: "trim_media",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputArgs(input, ["-ss", num(args.start_seconds)]), "-t", num(duration), ...options,
              ...muxArgs(target.extension), `file:${target.staged}`,
            ],
            { signal: job.signal, duration, onProgress: job.progress, output: target.staged },
          );
        },
      });
    }),
  );

  server.registerTool(
    "transform_video",
    {
      title: "Transform video",
      description:
        "Crop, rotate, flip, resize, change speed or change frame rate, in that order. Use any combination. " +
        "Keeps all audio tracks and drops subtitles.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        crop: z
          .strictObject({
            x: z.number().int().min(0),
            y: z.number().int().min(0),
            width: dimension,
            height: dimension,
          })
          .optional()
          .describe("Area to keep, in displayed pixels from the top left"),
        rotate: z.union([z.literal(90), z.literal(180), z.literal(270)]).optional().describe("Degrees clockwise"),
        flip: z.enum(["horizontal", "vertical"]).optional(),
        width: dimension.optional().describe("With only a width or a height, the aspect ratio is kept"),
        height: dimension.optional(),
        fit: z
          .enum(["contain", "pad", "cover", "stretch"])
          .default("contain")
          .describe(
            "Used when both width and height are set. contain: fit inside. pad: fit inside and add black bars. " +
              "cover: fill and crop the rest. stretch: ignore the aspect ratio",
          ),
        speed: z.number().min(0.25).max(4).optional().describe("2 is twice as fast. Keeps the audio pitch"),
        fps: z.number().min(1).max(120).optional(),
        quality,
        ...outputFields(VIDEO_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "transform_video", async (args, context) => {
      const { crop, rotate, flip, width, height, fit, fps } = args;
      const speed = args.speed ?? 1;
      if (!crop && !rotate && !flip && !width && !height && !fps && speed === 1) {
        throw new MediaError("INVALID_ARGUMENT", "Choose at least one change to make");
      }
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, VIDEO_EXTENSIONS, args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const video = requireVideo(info);

      const filters: string[] = [];
      let size = { w: video.width, h: video.height };
      if (crop) {
        if (crop.x + crop.width > size.w || crop.y + crop.height > size.h) {
          throw new MediaError("INVALID_ARGUMENT", `The crop area is outside the ${size.w}x${size.h} video`);
        }
        filters.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`);
        size = { w: crop.width, h: crop.height };
      }
      if (rotate === 180) filters.push("hflip,vflip");
      else if (rotate) {
        filters.push(`transpose=${rotate === 90 ? 1 : 2}`);
        size = { w: size.h, h: size.w };
      }
      if (flip) filters.push(flip === "horizontal" ? "hflip" : "vflip");
      if (width && height && fit !== "stretch") {
        const ratios = [width / size.w, height / size.h];
        const ratio = fit === "cover" ? Math.max(...ratios) : Math.min(...ratios);
        const scaled = { w: even(size.w * ratio), h: even(size.h * ratio) };
        assertSize(scaled.w, scaled.h);
        filters.push(`scale=${scaled.w}:${scaled.h}`);
        const box = { w: even(width), h: even(height) };
        if (fit === "pad") {
          filters.push(
            `pad=${Math.max(box.w, scaled.w)}:${Math.max(box.h, scaled.h)}:(ow-iw)/2:(oh-ih)/2`,
          );
        }
        if (fit === "cover") filters.push(`crop=${Math.min(box.w, scaled.w)}:${Math.min(box.h, scaled.h)}`);
        filters.push("setsar=1");
      } else if (width || height) {
        const w = even(width ?? (size.w * height!) / size.h);
        const h = even(height ?? (size.h * width!) / size.w);
        assertSize(w, h);
        filters.push(`scale=${w}:${h}`, "setsar=1");
      } else {
        filters.push(EVEN_SIZE);
      }
      if (speed !== 1) filters.push(`setpts=PTS/${num(speed)}`);
      if (fps) filters.push(`fps=${num(fps)}`);

      const codecs = reencodeArgs(ffmpeg, info, target.extension, args.quality);
      const duration = info.duration_seconds === null ? null : info.duration_seconds / speed;
      return startJob(services, context, {
        tool: "transform_video",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputArgs(input), "-vf", filters.join(","),
              ...(speed !== 1 && audioOf(info) ? ["-af", tempo(speed)] : []),
              ...codecs, ...muxArgs(target.extension), `file:${target.staged}`,
            ],
            { signal: job.signal, duration, onProgress: job.progress, output: target.staged },
          );
        },
      });
    }),
  );

  server.registerTool(
    "compress_to_size",
    {
      title: "Compress to a target size",
      description:
        "Compress a video to stay under a file size limit, for example for email or chat uploads. " +
        "Creates an H.264/AAC MP4 with two-pass encoding and keeps the first audio track. " +
        "Fails if the limit can't be met.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        max_size_mb: z.number().min(0.1).max(100_000).describe("Size limit in megabytes (1 MB = 1,000,000 bytes)"),
        max_height: dimension
          .optional()
          .describe("Scale down to this height. Recommended when the limit is tight, for example 720"),
        ...outputFields(["mp4"]),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "compress_to_size", async (args, context) => {
      ffmpeg.requireEncoder("libx264", "aac");
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, ["mp4"], args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const video = requireVideo(info);
      const audio = audioOf(info);
      const duration = requireDuration(info);
      const limit = Math.floor(args.max_size_mb * 1e6);

      const totalRate = (limit * 8 * 0.96) / duration;
      const audioRate = audio ? Math.round(Math.min(128_000, Math.max(32_000, totalRate * 0.15))) : 0;
      const firstRate = Math.floor(totalRate - audioRate);
      const minimumRate = 40_000;
      if (firstRate < minimumRate) {
        const smallest = Math.ceil(((minimumRate + audioRate) * duration) / 8 / 0.96 / 1e5) / 10;
        throw new MediaError(
          "INVALID_ARGUMENT",
          `${args.max_size_mb} MB is too small for ${Math.round(duration)} seconds of video. ` +
            `Use at least about ${smallest} MB, or trim the video first`,
        );
      }
      const filter =
        args.max_height && args.max_height < video.height
          ? `scale=${even((video.width * args.max_height) / video.height)}:${even(args.max_height)}`
          : EVEN_SIZE;

      return startJob(services, context, {
        tool: "compress_to_size",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          const passLog = join(job.workDir, "pass");
          let videoRate = firstRate;
          // Each attempt has two passes. The second attempt only runs if the first one is too large.
          for (let attempt = 0; attempt < 2; attempt++) {
            const step = (pass: number) => (part: number) => job.progress((attempt * 2 + pass + part) / 4);
            const encode = [
              ...inputArgs(input), "-map", `0:${video.index}`, "-vf", filter,
              "-c:v", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p", "-b:v", String(videoRate),
              ...ffmpeg.threadArgs, "-passlogfile", passLog,
            ];
            await ffmpeg.exec([...encode, "-pass", "1", "-an", "-f", "null", "-"], {
              signal: job.signal, duration, onProgress: step(0),
            });
            await ffmpeg.exec(
              [
                ...encode, "-pass", "2",
                ...(audio
                  ? ["-map", `0:${audio.index}`, "-c:a", "aac", "-b:a", String(audioRate), "-ac", "2"]
                  : []),
                ...muxArgs("mp4"), `file:${target.staged}`,
              ],
              { signal: job.signal, duration, onProgress: step(1), output: target.staged },
            );
            const { size } = await stat(target.staged);
            if (size <= limit) return { limit_bytes: limit, video_bitrate: videoRate, audio_bitrate: audioRate };
            videoRate = Math.floor(videoRate * (limit / size) * 0.93);
            if (videoRate < minimumRate / 2) break;
          }
          throw new MediaError(
            "LIMIT_EXCEEDED",
            "Could not get under the size limit. Raise max_size_mb, lower max_height, or trim the video",
          );
        },
      });
    }),
  );

  server.registerTool(
    "create_gif",
    {
      title: "Create a GIF",
      description: "Turn up to 60 seconds of video into a looping GIF with its own colour palette.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        start_seconds: seconds("Where the GIF starts").default(0),
        duration_seconds: z.number().min(0.1).max(60).default(5),
        fps: z.number().int().min(1).max(30).default(12),
        width: z.number().int().min(16).max(1280).default(480).describe("Maximum width. Never enlarges the video"),
        ...outputFields(["gif"]),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "create_gif", async (args, context) => {
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, ["gif"], args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const video = requireVideo(info);
      const total = requireDuration(info);
      if (args.start_seconds >= total) {
        throw new MediaError("INVALID_ARGUMENT", `start_seconds is past the end (${total} seconds)`);
      }
      const duration = Math.min(args.duration_seconds, total - args.start_seconds);
      const width = even(Math.min(args.width, video.width));
      const height = even((width * video.height) / video.width);
      const frames = `fps=${args.fps},scale=${width}:${height}:flags=lanczos`;
      const source = inputArgs(input, ["-ss", num(args.start_seconds), "-t", num(duration)]);
      return startJob(services, context, {
        tool: "create_gif",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          // Two passes, because a single pass would hold every frame in memory.
          const palette = join(job.workDir, "palette.png");
          await ffmpeg.exec(
            [
              ...source, "-map", `0:${video.index}`, "-vf", `${frames},palettegen=stats_mode=diff`,
              "-frames:v", "1", "-f", "image2", "-update", "1", `file:${palette}`,
            ],
            { signal: job.signal },
          );
          job.progress(0.4);
          await ffmpeg.exec(
            [
              ...source, ...inputArgs(palette),
              "-filter_complex", `[0:${video.index}]${frames}[v];[v][1:v]paletteuse=dither=sierra2_4a[out]`,
              "-map", "[out]", "-loop", "0", `file:${target.staged}`,
            ],
            {
              signal: job.signal, duration, output: target.staged,
              onProgress: (part) => job.progress(0.4 + part * 0.6),
            },
          );
        },
      });
    }),
  );
};
