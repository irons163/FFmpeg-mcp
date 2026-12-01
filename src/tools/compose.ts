import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod/v4";
import {
  audioArgs, audioFileArgs, container, EVEN_SIZE, isVideoExtension, MAX_DIMENSION, MEDIA_EXTENSIONS, muxArgs,
  reencodeArgs, VIDEO_EXTENSIONS, videoArgs, videoFileCodecs,
} from "../codecs.ts";
import { MediaError } from "../errors.ts";
import {
  audioOf, inputArgs, type MediaInfo, requireAudio, requireDuration, requireVideo, subtitleInputArgs,
} from "../ffmpeg.ts";
import {
  enableBetween, guard, inputPath, jobSchema, num, outputFields, path, placement, POSITIONS, positiveSeconds,
  quality, type Register, seconds, startJob, WRITES,
} from "./shared.ts";

const MAX_SUBTITLE_BYTES = 10 * 1024 * 1024;
const MAX_FONT_BYTES = 64 * 1024 * 1024;
const color = z
  .string()
  .regex(/^(#[0-9a-fA-F]{6}|[a-zA-Z]{3,20})$/)
  .describe("Colour name or #RRGGBB");
const startAt = seconds("When it appears. Defaults to the start").optional();
const endAt = positiveSeconds("When it disappears. Defaults to the end").optional();

export const registerComposeTools: Register = (server, services) => {
  const { ffmpeg, limiter, paths } = services;

  server.registerTool(
    "concat_media",
    {
      title: "Join media",
      description:
        "Join 2 to 20 videos, or 2 to 20 audio files, in order. Always re-encodes, so the files can have different " +
        "codecs, sizes and frame rates. Videos are fitted into one frame size with black bars, and videos without " +
        "sound get silence. Can crossfade between clips. Uses each file's first audio track.",
      inputSchema: z.strictObject({
        input_paths: z.array(path("Input file")).min(2).max(20),
        width: z.number().int().min(16).max(MAX_DIMENSION).optional().describe("Defaults to the first video's width"),
        height: z.number().int().min(16).max(MAX_DIMENSION).optional().describe("Defaults to the first video's height"),
        fps: z.number().min(1).max(120).optional().describe("Defaults to the first video's frame rate, up to 60"),
        crossfade_seconds: z
          .number().min(0).max(10).default(0)
          .describe("Length of the crossfade between clips. 0 means a straight cut"),
        quality,
        ...outputFields(MEDIA_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "concat_media", async (args, context) => {
      const inputs: string[] = [];
      for (const requested of args.input_paths) inputs.push(await paths.input(requested));
      const target = await paths.output(args.output_path, MEDIA_EXTENSIONS, args.overwrite, inputs);
      const infos: MediaInfo[] = [];
      for (const input of inputs) {
        infos.push(await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal)));
      }
      const durations = infos.map(requireDuration);
      const fade = args.crossfade_seconds;
      // Clips in the middle fade at both ends.
      if (fade > 0 && durations.some((duration) => duration <= fade * 2)) {
        throw new MediaError("INVALID_ARGUMENT", "Every clip must be more than twice as long as crossfade_seconds");
      }

      const withVideo = isVideoExtension(target.extension);
      const withAudio = !withVideo || infos.some((info) => audioOf(info));
      const total = durations.reduce((sum, value) => sum + value, 0) - fade * (inputs.length - 1);
      const graph: string[] = [];

      if (withVideo) {
        const first = requireVideo(infos[0]!);
        const width = Math.max(2, Math.floor((args.width ?? first.width) / 2) * 2);
        const height = Math.max(2, Math.floor((args.height ?? first.height) / 2) * 2);
        if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
          throw new MediaError("LIMIT_EXCEEDED", `Set a width and height up to ${MAX_DIMENSION}`);
        }
        const fps = args.fps ?? Math.min(60, Math.max(1, first.frame_rate ?? 30));
        infos.forEach((info, i) => {
          graph.push(
            `[${i}:${requireVideo(info).index}]` +
              `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
              `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${num(fps)},format=yuv420p,` +
              // Give picture and sound the same length, so later clips stay in sync.
              `tpad=stop=-1:stop_mode=clone,trim=duration=${num(durations[i]!)},setpts=PTS-STARTPTS,` +
              // FFmpeg 7.1 loses the frame rate by this point, and xfade needs a constant one.
              `fps=${num(fps)}[v${i}]`,
          );
        });
      }
      if (withAudio) {
        infos.forEach((info, i) => {
          const audio = withVideo ? audioOf(info) : requireAudio(info);
          const source = audio
            ? `[${i}:${audio.index}]aresample=48000:async=1:first_pts=0,` +
              "aformat=sample_fmts=fltp:channel_layouts=stereo,apad"
            : "anullsrc=r=48000:cl=stereo,aformat=sample_fmts=fltp";
          graph.push(`${source},atrim=duration=${num(durations[i]!)},asetpts=PTS-STARTPTS[a${i}]`);
        });
      }

      if (fade > 0) {
        if (withVideo) ffmpeg.requireFilter("xfade");
        let elapsed = durations[0]!;
        let video = "[v0]";
        let audio = "[a0]";
        for (let i = 1; i < inputs.length; i++) {
          if (withVideo) {
            graph.push(
              `${video}[v${i}]xfade=transition=fade:duration=${num(fade)}:offset=${num(elapsed - fade)}[vx${i}]`,
            );
            video = `[vx${i}]`;
          }
          if (withAudio) {
            graph.push(`${audio}[a${i}]acrossfade=d=${num(fade)}[ax${i}]`);
            audio = `[ax${i}]`;
          }
          elapsed += durations[i]! - fade;
        }
        if (withVideo) graph.push(`${video}null[v]`);
        if (withAudio) graph.push(`${audio}anull[a]`);
      } else {
        const segments = infos
          .map((_, i) => (withVideo ? `[v${i}]` : "") + (withAudio ? `[a${i}]` : ""))
          .join("");
        graph.push(
          `${segments}concat=n=${inputs.length}:v=${withVideo ? 1 : 0}:a=${withAudio ? 1 : 0}` +
            (withVideo ? "[v]" : "") + (withAudio ? "[a]" : ""),
        );
      }

      const output = withVideo
        ? [
            "-map", "[v]", ...videoArgs(ffmpeg, target.extension, { quality: args.quality }),
            ...(withAudio ? ["-map", "[a]", ...audioArgs(ffmpeg, target.extension, {})] : []),
          ]
        : ["-map", "[a]", ...audioFileArgs(ffmpeg, target.extension)];
      return startJob(services, context, {
        tool: "concat_media",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputs.flatMap((input) => inputArgs(input)), "-filter_complex", graph.join(";"), ...output,
              ...muxArgs(target.extension), `file:${target.staged}`,
            ],
            { signal: job.signal, duration: total, onProgress: job.progress, output: target.staged },
          );
        },
      });
    }),
  );

  server.registerTool(
    "overlay_media",
    {
      title: "Overlay an image or video",
      description:
        "Put an image (such as a logo) or another video (picture-in-picture) on top of a video. " +
        "Keeps the main video's audio tracks and length. The overlay's sound is not used.",
      inputSchema: z.strictObject({
        input_path: inputPath.describe("Main video"),
        overlay_path: path("Image or video to put on top. PNG transparency is kept"),
        position: z.enum(POSITIONS).default("bottom-right"),
        margin: z.number().int().min(0).max(2000).default(20).describe("Distance from the edges in pixels"),
        width_percent: z
          .number().min(1).max(100).default(20)
          .describe("Overlay width as a percentage of the main video's width"),
        opacity: z.number().min(0.05).max(1).default(1),
        start_seconds: startAt,
        end_seconds: endAt,
        quality,
        ...outputFields(VIDEO_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "overlay_media", async (args, context) => {
      const { signal } = context.mcpReq;
      const enable = enableBetween(args.start_seconds, args.end_seconds);
      const input = await paths.input(args.input_path);
      const overlay = await paths.input(args.overlay_path);
      const target = await paths.output(args.output_path, VIDEO_EXTENSIONS, args.overwrite, [input, overlay]);
      const info = await limiter.run(() => ffmpeg.probe(input, signal));
      const overlayInfo = await limiter.run(() => ffmpeg.probe(overlay, signal));
      const video = requireVideo(info);
      const top = requireVideo(overlayInfo);
      const duration = requireDuration(info);
      const width = Math.max(2, Math.round((video.width * args.width_percent) / 100));
      const height = Math.max(2, Math.round((width * top.height) / top.width));
      if (height > MAX_DIMENSION) throw new MediaError("LIMIT_EXCEEDED", "The overlay would be too tall");

      const place = placement(args.position, args.margin, { w: "W", h: "H" }, { w: "w", h: "h" });
      const graph = [
        `[1:${top.index}]scale=${width}:${height},format=rgba,colorchannelmixer=aa=${num(args.opacity)}[top]`,
        // A still image is a single frame, which overlay repeats until the main video ends.
        `[0:${video.index}][top]overlay=${place}:eof_action=repeat${enable},${EVEN_SIZE}[out]`,
      ].join(";");
      const output = [
        "-map", "[out]", "-map", "0:a?", ...videoFileCodecs(ffmpeg, info, target.extension, args.quality),
      ];
      return startJob(services, context, {
        tool: "overlay_media",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await ffmpeg.exec(
            [
              ...inputArgs(input), ...inputArgs(overlay), "-filter_complex", graph, ...output,
              "-t", num(duration), ...muxArgs(target.extension), `file:${target.staged}`,
            ],
            { signal: job.signal, duration, onProgress: job.progress, output: target.staged },
          );
        },
      });
    }),
  );

  server.registerTool(
    "add_text",
    {
      title: "Add text to a video",
      description:
        "Draw text on a video, such as a title or caption. Text is drawn exactly as given and can have several " +
        "lines. Needs FFmpeg's drawtext filter (see get_capabilities). For Chinese, Japanese or Korean text, set " +
        "font_path unless the server has a suitable default font.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        text: z.string().min(1).max(2000),
        position: z.enum(POSITIONS).default("bottom"),
        margin: z.number().int().min(0).max(2000).default(40).describe("Distance from the edges in pixels"),
        font_size: z.number().int().min(8).max(500).default(48),
        font_path: path("TTF, OTF or TTC font file in an allowed directory").optional(),
        color: color.default("white"),
        box_opacity: z.number().min(0).max(1).default(0.5).describe("Black box behind the text. 0 hides it"),
        start_seconds: startAt,
        end_seconds: endAt,
        quality,
        ...outputFields(VIDEO_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "add_text", async (args, context) => {
      ffmpeg.requireFilter("drawtext");
      const enable = enableBetween(args.start_seconds, args.end_seconds);
      const input = await paths.input(args.input_path);
      const font = args.font_path === undefined ? undefined : await paths.input(args.font_path, MAX_FONT_BYTES);
      if (font && !/\.(ttf|otf|ttc)$/i.test(font)) {
        throw new MediaError("INVALID_ARGUMENT", "font_path must be a .ttf, .otf or .ttc file");
      }
      const target = await paths.output(args.output_path, VIDEO_EXTENSIONS, args.overwrite, [
        input, ...(font ? [font] : []),
      ]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const codecs = reencodeArgs(ffmpeg, info, target.extension, args.quality);
      const place = placement(args.position, args.margin, { w: "w", h: "h" }, { w: "text_w", h: "text_h" });
      const filter =
        // Text and font are read from fixed names in the work directory, so nothing needs escaping.
        `drawtext=textfile=text.txt:expansion=none${font ? ":fontfile=font" : ""}:` +
        `fontsize=${args.font_size}:fontcolor=${args.color}:${place}` +
        (args.box_opacity > 0 ? `:box=1:boxborderw=12:boxcolor=black@${num(args.box_opacity)}` : "") +
        `${enable},${EVEN_SIZE}`;
      return startJob(services, context, {
        tool: "add_text",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          await writeFile(join(job.workDir, "text.txt"), args.text, "utf8");
          if (font) await copyFile(font, join(job.workDir, "font"));
          await ffmpeg.exec(
            [
              ...inputArgs(input), "-vf", filter, ...codecs, ...muxArgs(target.extension),
              `file:${target.staged}`,
            ],
            {
              signal: job.signal, cwd: job.workDir, duration: info.duration_seconds, onProgress: job.progress,
              output: target.staged,
            },
          );
        },
      });
    }),
  );

  server.registerTool(
    "add_subtitles",
    {
      title: "Add subtitles",
      description:
        "Add a UTF-8 SRT, ASS or WebVTT subtitle file to a video. soft adds a track viewers can turn on or off, " +
        "without re-encoding. burn draws the subtitles into the picture permanently, and needs FFmpeg's subtitles " +
        "filter (see get_capabilities). Keeps all audio tracks and replaces existing subtitle tracks.",
      inputSchema: z.strictObject({
        input_path: inputPath,
        subtitle_path: path("Subtitle file: .srt, .ass or .vtt"),
        mode: z.enum(["soft", "burn"]).default("soft"),
        language: z
          .string().regex(/^[a-z]{3}$/).default("und")
          .describe("Three-letter language code for soft subtitles, such as eng, chi or jpn"),
        font_name: z
          .string().regex(/^[\p{L}\p{N} _-]{1,80}$/u).optional()
          .describe('Font installed on the server, for burn. For example "Noto Sans CJK TC"'),
        font_size: z.number().int().min(6).max(100).optional().describe("Font size for burn"),
        quality,
        ...outputFields(VIDEO_EXTENSIONS),
      }),
      outputSchema: jobSchema,
      annotations: WRITES,
    },
    guard(services, "add_subtitles", async (args, context) => {
      if (args.mode === "burn") ffmpeg.requireFilter("subtitles");
      const input = await paths.input(args.input_path);
      const subtitles = await paths.input(args.subtitle_path, MAX_SUBTITLE_BYTES);
      const target = await paths.output(args.output_path, VIDEO_EXTENSIONS, args.overwrite, [input, subtitles]);
      const info = await limiter.run(() => ffmpeg.probe(input, context.mcpReq.signal));
      const video = requireVideo(info);
      const progress = { duration: info.duration_seconds, output: target.staged };

      if (args.mode === "soft") {
        return startJob(services, context, {
          tool: "add_subtitles",
          wait: args.wait_seconds,
          target,
          run: async (job) => {
            await ffmpeg.exec(
              [
                ...inputArgs(input), ...subtitleInputArgs(subtitles),
                "-map", `0:${video.index}`, "-map", "0:a?", "-map", "1:s:0",
                "-c", "copy", "-c:s", container(target.extension).subtitle,
                "-metadata:s:s:0", `language=${args.language}`,
                ...muxArgs(target.extension), `file:${target.staged}`,
              ],
              { ...progress, signal: job.signal, onProgress: job.progress },
            );
          },
        });
      }

      const codecs = reencodeArgs(ffmpeg, info, target.extension, args.quality);
      const style = [
        ...(args.font_name ? [`FontName=${args.font_name}`] : []),
        ...(args.font_size ? [`FontSize=${args.font_size}`] : []),
      ].join(",");
      return startJob(services, context, {
        tool: "add_subtitles",
        wait: args.wait_seconds,
        target,
        run: async (job) => {
          // The subtitles filter opens files without any format whitelist. Converting first, with the
          // whitelist on, means it only ever sees a file that FFmpeg itself wrote.
          await ffmpeg.exec(
            [...subtitleInputArgs(subtitles), "-map", "0:s:0", `file:${join(job.workDir, "subtitles.ass")}`],
            { signal: job.signal },
          );
          await ffmpeg.exec(
            [
              ...inputArgs(input),
              "-vf", `subtitles=filename=subtitles.ass${style && `:force_style='${style}'`},${EVEN_SIZE}`,
              ...codecs, ...muxArgs(target.extension), `file:${target.staged}`,
            ],
            { ...progress, signal: job.signal, cwd: job.workDir, onProgress: job.progress },
          );
        },
      });
    }),
  );
};
