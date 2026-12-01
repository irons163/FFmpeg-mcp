import type { Config } from "./config.ts";
import { MediaError } from "./errors.ts";
import type { PathPolicy } from "./paths.ts";
import { run, type RunResult } from "./process.ts";

/**
 * Self-contained demuxers only. Playlist and script formats (concat, hls, dash, sdp, lavfi, ...)
 * are left out because they can open other files or URLs, which would bypass the path policy.
 */
const INPUT_FORMATS = [
  "mov", "matroska", "avi", "flv", "mpegts", "mpeg", "asf", "ogg", "mxf", "ivf", "gif", "apng", "dv",
  "mp3", "wav", "w64", "flac", "aac", "ac3", "eac3", "aiff", "amr", "caf", "au", "dts", "ape", "wv", "tta",
  "image2", "png_pipe", "jpeg_pipe", "webp_pipe", "bmp_pipe", "tiff_pipe",
].join(",");
const SUBTITLE_FORMATS = "srt,ass,webvtt";
/** Stops small files that decode to enormous pictures. Leaves room for 8K video and large photos. */
const MAX_PIXELS = 100_000_000;

export function inputArgs(path: string, before: readonly string[] = [], formats = INPUT_FORMATS): string[] {
  return [
    ...before,
    "-max_pixels", String(MAX_PIXELS),
    "-protocol_whitelist", "file",
    "-format_whitelist", formats,
    "-i", `file:${path}`,
  ];
}

export function subtitleInputArgs(path: string): string[] {
  return inputArgs(path, [], SUBTITLE_FORMATS);
}

export interface StreamInfo {
  index: number;
  type: string;
  codec: string | null;
  duration_seconds: number | null;
  bit_rate: number | null;
  language: string | null;
  width: number | null;
  height: number | null;
  rotation: number | null;
  frame_rate: number | null;
  pixel_format: string | null;
  color_transfer: string | null;
  sample_rate: number | null;
  channels: number | null;
  attached_picture: boolean;
}

export interface MediaInfo {
  path: string;
  format: string;
  duration_seconds: number | null;
  size_bytes: number;
  bit_rate: number | null;
  streams: StreamInfo[];
}

export interface VideoStream extends StreamInfo {
  /** Dimensions as displayed, after FFmpeg applies rotation metadata. */
  width: number;
  height: number;
}

interface RawStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  duration?: string;
  bit_rate?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  pix_fmt?: string;
  color_transfer?: string;
  sample_rate?: string;
  channels?: number;
  tags?: Record<string, string>;
  disposition?: Record<string, number>;
  side_data_list?: Array<{ rotation?: number }>;
}

interface RawProbe {
  format?: { format_name?: string; duration?: string; size?: string; bit_rate?: string };
  streams?: RawStream[];
}

function numeric(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function rate(value: string | undefined): number | null {
  const [top, bottom] = (value ?? "").split("/").map(Number);
  if (!top || !bottom) return null;
  return Math.round((top / bottom) * 1000) / 1000;
}

function toStream(raw: RawStream): StreamInfo {
  const rotation = raw.side_data_list?.find((data) => data.rotation !== undefined)?.rotation ?? null;
  const sideways = rotation !== null && Math.abs(rotation) % 180 === 90;
  const width = raw.width || null;
  const height = raw.height || null;
  return {
    index: raw.index,
    type: raw.codec_type ?? "unknown",
    codec: raw.codec_name ?? null,
    duration_seconds: numeric(raw.duration),
    bit_rate: numeric(raw.bit_rate),
    language: raw.tags?.language ?? null,
    width: sideways ? height : width,
    height: sideways ? width : height,
    rotation,
    frame_rate: raw.codec_type === "video" ? rate(raw.avg_frame_rate) : null,
    pixel_format: raw.pix_fmt ?? null,
    color_transfer: raw.color_transfer ?? null,
    sample_rate: numeric(raw.sample_rate),
    channels: raw.channels ?? null,
    attached_picture: raw.disposition?.attached_pic === 1,
  };
}

/** The main picture, ignoring cover art. */
export function videoOf(info: MediaInfo): VideoStream | undefined {
  return info.streams.find(
    (stream): stream is VideoStream =>
      stream.type === "video" && !stream.attached_picture && stream.width !== null && stream.height !== null,
  );
}

export function audioOf(info: MediaInfo): StreamInfo | undefined {
  return info.streams.find((stream) => stream.type === "audio");
}

export function requireVideo(info: MediaInfo): VideoStream {
  const stream = videoOf(info);
  if (!stream) throw new MediaError("INVALID_ARGUMENT", `No video stream in ${info.path}`);
  return stream;
}

export function requireAudio(info: MediaInfo): StreamInfo {
  const stream = audioOf(info);
  if (!stream) throw new MediaError("INVALID_ARGUMENT", `No audio stream in ${info.path}`);
  return stream;
}

export function requireDuration(info: MediaInfo): number {
  if (!info.duration_seconds || info.duration_seconds <= 0) {
    throw new MediaError("INVALID_ARGUMENT", `Could not determine the duration of ${info.path}`);
  }
  return info.duration_seconds;
}

export interface Capabilities {
  ffmpegVersion: string;
  ffprobeVersion: string;
  encoders: Set<string>;
  filters: Set<string>;
}

export interface ExecOptions {
  signal: AbortSignal;
  cwd?: string | undefined;
  /** Expected output duration, used to turn FFmpeg's position into a fraction. */
  duration?: number | null;
  onProgress?: ((fraction: number) => void) | undefined;
  onLog?: ((line: string) => void) | undefined;
  /** File to check against the output limits while FFmpeg runs. */
  output?: string | undefined;
}

type FfmpegConfig = Pick<Config, "ffmpegPath" | "ffprobePath" | "threads">;

export class Ffmpeg {
  readonly capabilities: Capabilities;
  readonly #config: FfmpegConfig;
  readonly #paths: PathPolicy;

  private constructor(config: FfmpegConfig, paths: PathPolicy, capabilities: Capabilities) {
    this.#config = config;
    this.#paths = paths;
    this.capabilities = capabilities;
  }

  static async create(config: FfmpegConfig, paths: PathPolicy): Promise<Ffmpeg> {
    const query = async (binary: string, ...args: string[]): Promise<string> => {
      const result = await run(binary, ["-hide_banner", ...args], { signal: AbortSignal.timeout(15_000) });
      if (result.code !== 0) throw new MediaError("UNSUPPORTED", `${binary} ${args.join(" ")} failed`);
      return result.stdout.toString("utf8");
    };
    const version = (text: string): string => /version (\S+)/.exec(text)?.[1] ?? "unknown";
    const names = (text: string, pattern: RegExp): Set<string> =>
      new Set(Array.from(text.matchAll(pattern), (match) => match[1]!));

    const [ffmpegVersion, ffprobeVersion, encoders, filters] = await Promise.all([
      query(config.ffmpegPath, "-version"),
      query(config.ffprobePath, "-version"),
      query(config.ffmpegPath, "-encoders"),
      query(config.ffmpegPath, "-filters"),
    ]);
    return new Ffmpeg(config, paths, {
      ffmpegVersion: version(ffmpegVersion),
      ffprobeVersion: version(ffprobeVersion),
      encoders: names(encoders, /^ [VAS][A-Z.]{5} (\w\S*)/gm),
      filters: names(filters, /^ [A-Z.|]{2,3} +(\w+) +\S+->\S+/gm),
    });
  }

  requireEncoder(...names: string[]): void {
    for (const name of names) {
      if (!this.capabilities.encoders.has(name)) {
        throw new MediaError("UNSUPPORTED", `This FFmpeg build has no ${name} encoder. Choose another codec or format`);
      }
    }
  }

  requireFilter(...names: string[]): void {
    for (const name of names) {
      if (!this.capabilities.filters.has(name)) {
        throw new MediaError(
          "UNSUPPORTED",
          `This FFmpeg build has no ${name} filter. Install a full build (with libass and libfreetype) to use it`,
        );
      }
    }
  }

  async probe(path: string, signal: AbortSignal): Promise<MediaInfo> {
    const result = await run(
      this.#config.ffprobePath,
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", ...inputArgs(path)],
      { signal: AbortSignal.any([signal, timeout(30_000, "Reading the media information")]) },
    );
    if (result.code !== 0) throw failed(result, "Could not read the file as supported media");
    const raw = JSON.parse(result.stdout.toString("utf8")) as RawProbe;
    const info: MediaInfo = {
      path,
      format: raw.format?.format_name ?? "unknown",
      duration_seconds: numeric(raw.format?.duration),
      size_bytes: numeric(raw.format?.size) ?? 0,
      bit_rate: numeric(raw.format?.bit_rate),
      streams: (raw.streams ?? []).map(toStream),
    };
    if (info.streams.length === 0) throw new MediaError("INVALID_ARGUMENT", `No media streams in ${path}`);
    return info;
  }

  async exec(args: readonly string[], options: ExecOptions): Promise<RunResult> {
    const { duration, onProgress, output } = options;
    const result = await run(
      this.#config.ffmpegPath,
      [
        "-hide_banner", "-nostdin", "-nostats", "-y",
        "-loglevel", options.onLog ? "info" : "error",
        "-progress", "pipe:1",
        "-filter_complex_threads", String(this.#config.threads),
        "-filter_threads", String(this.#config.threads),
        ...args,
      ],
      {
        signal: options.signal,
        cwd: options.cwd,
        onStdoutLine: (line) => {
          const position = /^out_time_us=(\d+)/.exec(line);
          if (position && duration) onProgress?.(Math.min(1, Number(position[1]) / 1e6 / duration));
        },
        onStderrLine: options.onLog,
        watch: output === undefined ? undefined : () => this.#paths.assertWithinLimits(output),
      },
    );
    if (result.code !== 0) throw failed(result, "FFmpeg failed");
    if (output !== undefined) await this.#paths.assertWithinLimits(output);
    return result;
  }

  /** Output-side thread limit for encoders. */
  get threadArgs(): string[] {
    return ["-threads", String(this.#config.threads)];
  }

  /** Decodes one frame to an in-memory JPEG. */
  async frame(path: string, stream: number, at: number, width: number, signal: AbortSignal): Promise<Buffer> {
    const result = await run(
      this.#config.ffmpegPath,
      [
        "-hide_banner", "-nostdin", "-loglevel", "error",
        ...inputArgs(path, ["-ss", String(at)]),
        "-map", `0:${stream}`, "-frames:v", "1",
        "-vf", `scale='min(${width},iw)':-2`,
        "-c:v", "mjpeg", "-pix_fmt", "yuvj420p", "-strict", "unofficial", "-q:v", "4",
        "-f", "image2pipe", "pipe:1",
      ],
      { signal: AbortSignal.any([signal, timeout(30_000, "Decoding the frame")]), maxStdoutBytes: 4 * 1024 * 1024 },
    );
    if (result.code !== 0) throw failed(result, "Could not decode the frame");
    if (result.stdout.length === 0) {
      throw new MediaError("INVALID_ARGUMENT", `There is no video frame at ${at} seconds`);
    }
    return result.stdout;
  }
}

function timeout(ms: number, action: string): AbortSignal {
  const controller = new AbortController();
  setTimeout(
    () => controller.abort(new MediaError("TIMEOUT", `${action} took longer than ${ms / 1000} seconds`)),
    ms,
  ).unref();
  return controller.signal;
}

function failed(result: RunResult, summary: string): MediaError {
  const detail = result.stderr.trim().split("\n").slice(-12).join("\n").slice(-2000);
  return new MediaError("FFMPEG_FAILED", detail ? `${summary}:\n${detail}` : `${summary} (exit code ${result.code})`);
}
