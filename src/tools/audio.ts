import * as z from "zod/v4";
import {
  AUDIO_EXTENSIONS, audioArgs, audioFileArgs, EVEN_SIZE, isVideoExtension, MEDIA_EXTENSIONS, muxArgs,
  VIDEO_EXTENSIONS, videoArgs,
} from "../codecs.ts";
import { MediaError } from "../errors.ts";
import { audioOf, inputArgs, requireAudio, requireDuration, requireVideo } from "../ffmpeg.ts";
import { loudnormFilter, measureLoudness } from "./loudness.ts";
import {
  bitrate, guard, inputPath, jobSchema, num, outputFields, path, positiveSeconds, quality, type Register,
  startJob, WRITES,
} from "./shared.ts";

const gain = z.number().min(-60).max(30);
const videoMode = z
  .enum(["copy", "reencode"])
  .default("copy")
  .describe("copy keeps the picture untouched. Use reencode if the output container can't hold the original codec");

export const registerAudioTools: Register = (server, services) => {
  const { ffmpeg, limiter, paths } = services;

  server.registerTool(
    "extract_audio",
    {
      title: "Extract or convert audio",
      description: "Save the audio of a video as an audio file, or convert an audio file to another format.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        track: z.number().int().min(0).max(63).default(0).describe("Audio track number, starting at 0"),
        audio_bitrate_kbps: bitrate,
        sample_rate: z
          .union([z.literal(16000), z.literal(24000), z.literal(44100), z.literal(48000)])
          .optional()
          .describe("In Hz. Speech recognition often needs 16000. opus and ogg don't support 44100"),
        channels: z.union([z.literal(1), z.literal(2)]).optional().describe("1 for mono, 2 for stereo"),
        ...outputFields(AUDIO_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "extract_audio", async (args, context) => {
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, AUDIO_EXTENSIONS, args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      requireAudio(info);
      const tracks = info.streams.filter((stream) => stream.type === "audio");
      const audio = tracks[args.track];
      if (!audio) {
        throw new MediaError("INVALID_ARGUMENT", `Track ${args.track} does not exist. Tracks found: ${tracks.length}`);
      }
      if (args.sample_rate === 44100 && (target.extension === "opus" || target.extension === "ogg")) {
        throw new MediaError("INVALID_ARGUMENT", "Opus does not support 44100 Hz. Use 48000");
      }
      const codec = audioFileArgs(ffmpeg, target.extension, {
        bitrate: args.audio_bitrate_kbps,
        channels: args.channels ?? audio.channels ?? 2,
      });
      return startJob(services, context, {
        tool: "extract_audio",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputArgs(input), "-map", `0:${audio.index}`, ...codec,
              ...(args.sample_rate ? ["-ar", String(args.sample_rate)] : []),
              ...(args.channels ? ["-ac", String(args.channels)] : []),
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
    "adjust_audio",
    {
      title: "Adjust audio",
      description:
        "Normalize loudness (two-pass EBU R128) or change the volume, and fade in or out. Works on the first audio " +
        "track of a video or audio file. Other audio tracks and subtitles are dropped.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        target_lufs: z
          .number().min(-50).max(-5).optional()
          .describe("Normalize to this loudness. Common values: -14 for streaming, -16 for podcasts, -23 for TV"),
        true_peak_db: z.number().min(-9).max(0).default(-1.5).describe("Peak limit used when normalizing"),
        volume_db: gain.optional().describe("Change the volume by this many dB. Can't be used with target_lufs"),
        fade_in_seconds: positiveSeconds("Length of the fade in").optional(),
        fade_out_seconds: positiveSeconds("Length of the fade out").optional(),
        audio_bitrate_kbps: bitrate,
        video_mode: videoMode,
        quality,
        ...outputFields(MEDIA_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "adjust_audio", async (args, context) => {
      const { target_lufs: lufs, volume_db: volume, fade_in_seconds: fadeIn, fade_out_seconds: fadeOut } = args;
      if (lufs !== undefined && volume !== undefined) {
        throw new MediaError("INVALID_ARGUMENT", "Use either target_lufs or volume_db, not both");
      }
      if (lufs === undefined && volume === undefined && !fadeIn && !fadeOut) {
        throw new MediaError("INVALID_ARGUMENT", "Choose at least one change to make");
      }
      const input = await paths.input(args.input_path);
      const target = await paths.output(args.output_path, MEDIA_EXTENSIONS, args.overwrite, [input]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const audio = requireAudio(info);
      const duration = requireDuration(info);
      if (Math.max(fadeIn ?? 0, fadeOut ?? 0) > duration) {
        throw new MediaError("INVALID_ARGUMENT", `A fade is longer than the file (${duration} seconds)`);
      }

      let output: string[];
      if (isVideoExtension(target.extension)) {
        const video = requireVideo(info);
        output = [
          "-map", `0:${video.index}`, "-map", `0:${audio.index}`,
          ...(args.video_mode === "copy"
            ? ["-c:v", "copy"]
            : ["-vf", EVEN_SIZE, ...videoArgs(ffmpeg, target.extension, { quality: args.quality })]),
          ...audioArgs(ffmpeg, target.extension, {
            bitrate: args.audio_bitrate_kbps, channels: audio.channels ?? 2,
          }),
        ];
      } else {
        output = [
          "-map", `0:${audio.index}`,
          ...audioFileArgs(ffmpeg, target.extension, {
            bitrate: args.audio_bitrate_kbps, channels: audio.channels ?? 2,
          }),
        ];
      }

      return startJob(services, context, {
        tool: "adjust_audio",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          const filters: string[] = [];
          let data: Record<string, unknown> | undefined;
          const measured = lufs !== undefined;
          if (lufs !== undefined) {
            const goal = { lufs, truePeak: args.true_peak_db };
            const before = await measureLoudness(
              ffmpeg, input, audio.index,
              { signal: job.signal, duration, onProgress: (part) => job.progress(part / 2) },
              goal,
            );
            const values = [
              before.integrated_lufs, before.true_peak_dbtp, before.loudness_range_lu, before.threshold_lufs,
              before.target_offset,
            ];
            if (values.includes(null)) {
              throw new MediaError("INVALID_ARGUMENT", "The audio is silent, so its loudness can't be normalized");
            }
            const [i, tp, lra, threshold, offset] = values;
            filters.push(
              `${loudnormFilter(goal)}:measured_I=${i}:measured_TP=${tp}:measured_LRA=${lra}:` +
                `measured_thresh=${threshold}:offset=${offset}:linear=true`,
              // loudnorm works at 192 kHz internally.
              "aresample=48000",
            );
            data = { loudness_before: before };
          }
          if (volume !== undefined) filters.push(`volume=${volume}dB`);
          if (fadeIn) filters.push(`afade=t=in:st=0:d=${num(fadeIn)}`);
          if (fadeOut) filters.push(`afade=t=out:st=${num(duration - fadeOut)}:d=${num(fadeOut)}`);
          await ffmpeg.exec(
            [
              ...inputArgs(input), "-af", filters.join(","), ...output, ...muxArgs(target.extension),
              `file:${target.staged}`,
            ],
            {
              signal: job.signal, duration, output: target.staged,
              onProgress: (part) => job.progress(measured ? 0.5 + part / 2 : part),
            },
          );
          return data;
        },
      });
    }),
  );

  server.registerTool(
    "add_audio",
    {
      title: "Add audio to a video",
      description:
        "Add music or narration to a video. mix blends it with the video's first audio track, and replace uses only " +
        "the new audio. The result is as long as the video: longer audio is cut, shorter audio ends in silence " +
        "unless loop is on. Other audio tracks and subtitles are dropped.",
      inputSchema: z.strictObject({
        input_path: inputPath.describe("Video file"),
        audio_path: path("Audio file, or a video whose audio should be used"),
        mode: z.enum(["mix", "replace"]).default("mix"),
        audio_volume_db: gain.default(0).describe("Volume change for the new audio. Try -15 for background music"),
        original_volume_db: gain.default(0).describe("Volume change for the original audio. Only used by mix"),
        loop: z.boolean().default(false).describe("Repeat the new audio until the video ends"),
        audio_bitrate_kbps: bitrate,
        video_mode: videoMode,
        quality,
        ...outputFields(VIDEO_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "add_audio", async (args, context) => {
      const { signal } = context.mcpReq;
      const input = await paths.input(args.input_path);
      const added = await paths.input(args.audio_path);
      const target = await paths.output(args.output_path, VIDEO_EXTENSIONS, args.overwrite, [input, added]);
      const info = await limiter.run(() => ffmpeg.probe(input, signal));
      const addedInfo = await limiter.run(() => ffmpeg.probe(added, signal));
      const video = requireVideo(info);
      const newAudio = requireAudio(addedInfo);
      const duration = requireDuration(info);
      const original = args.mode === "mix" ? audioOf(info) : undefined;

      const normalize = "aresample=48000,aformat=channel_layouts=stereo";
      const graph = [
        `[1:${newAudio.index}]${normalize},volume=${args.audio_volume_db}dB,apad[new]`,
        ...(original
          ? [
              `[0:${original.index}]${normalize},volume=${args.original_volume_db}dB,apad[old]`,
              // The limiter stops the sum of both tracks from clipping.
              "[old][new]amix=inputs=2:normalize=0,alimiter=level=0[out]",
            ]
          : ["[new]anull[out]"]),
      ].join(";");
      const videoOptions =
        args.video_mode === "copy"
          ? ["-c:v", "copy"]
          : ["-vf", EVEN_SIZE, ...videoArgs(ffmpeg, target.extension, { quality: args.quality })];
      const audioOptions = audioArgs(ffmpeg, target.extension, { bitrate: args.audio_bitrate_kbps });
      return startJob(services, context, {
        tool: "add_audio",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputArgs(input), ...inputArgs(added, args.loop ? ["-stream_loop", "-1"] : []),
              "-filter_complex", graph, "-map", `0:${video.index}`, "-map", "[out]",
              ...videoOptions, ...audioOptions, "-t", num(duration),
              ...muxArgs(target.extension), `file:${target.staged}`,
            ],
            { signal: job.signal, duration, onProgress: job.progress, output: target.staged },
          );
        },
      });
    }),
  );
};
