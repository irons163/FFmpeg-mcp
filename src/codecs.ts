import { MediaError } from "./errors.ts";
import { audioOf, type Ffmpeg, type MediaInfo, requireAudio, requireVideo } from "./ffmpeg.ts";

export const VIDEO_CODECS = ["h264", "h265", "vp9", "av1"] as const;
export const AUDIO_CODECS = ["aac", "mp3", "opus"] as const;
export const QUALITIES = ["high", "balanced", "small"] as const;
export type VideoCodec = (typeof VIDEO_CODECS)[number];
export type AudioCodec = (typeof AUDIO_CODECS)[number];
export type Quality = (typeof QUALITIES)[number];

interface Container {
  /** Supported codecs. The first one is the default. */
  video: readonly VideoCodec[];
  audio: readonly AudioCodec[];
  subtitle: string;
}

const CONTAINERS: Record<string, Container> = {
  mp4: { video: ["h264", "h265", "av1"], audio: ["aac", "mp3", "opus"], subtitle: "mov_text" },
  mov: { video: ["h264", "h265"], audio: ["aac", "mp3"], subtitle: "mov_text" },
  mkv: { video: ["h264", "h265", "vp9", "av1"], audio: ["aac", "mp3", "opus"], subtitle: "srt" },
  webm: { video: ["vp9", "av1"], audio: ["opus"], subtitle: "webvtt" },
};

const AUDIO_FILES: Record<string, string> = {
  mp3: "libmp3lame",
  m4a: "aac",
  wav: "pcm_s16le",
  flac: "flac",
  opus: "libopus",
  ogg: "libopus",
};

export const VIDEO_EXTENSIONS = Object.keys(CONTAINERS);
export const AUDIO_EXTENSIONS = Object.keys(AUDIO_FILES);
export const MEDIA_EXTENSIONS = [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS];

/** 4:2:0 video needs even dimensions. */
export const EVEN_SIZE = "scale=trunc(iw/2)*2:trunc(ih/2)*2";
export const MAX_DIMENSION = 8192;

const VIDEO_ENCODERS: Record<VideoCodec, { encoder: string; crf: Record<Quality, number>; args: string[] }> = {
  h264: { encoder: "libx264", crf: { high: 18, balanced: 23, small: 28 }, args: ["-preset", "medium"] },
  h265: {
    encoder: "libx265",
    crf: { high: 20, balanced: 26, small: 30 },
    args: ["-preset", "medium", "-x265-params", "log-level=error"],
  },
  vp9: {
    encoder: "libvpx-vp9",
    crf: { high: 24, balanced: 31, small: 37 },
    args: ["-b:v", "0", "-row-mt", "1", "-cpu-used", "2"],
  },
  av1: { encoder: "libsvtav1", crf: { high: 24, balanced: 32, small: 40 }, args: ["-preset", "8"] },
};

const AUDIO_ENCODERS: Record<AudioCodec, string> = { aac: "aac", mp3: "libmp3lame", opus: "libopus" };

export function isVideoExtension(extension: string): boolean {
  return extension in CONTAINERS;
}

export function container(extension: string): Container {
  const found = CONTAINERS[extension];
  if (!found) throw new MediaError("INVALID_ARGUMENT", `.${extension} is not a supported video container`);
  return found;
}

export function videoArgs(
  ffmpeg: Ffmpeg,
  extension: string,
  options: { codec?: VideoCodec | undefined; quality: Quality; crf?: number | undefined },
): string[] {
  const supported = container(extension).video;
  const codec = options.codec ?? supported[0]!;
  if (!supported.includes(codec)) {
    throw new MediaError("INVALID_ARGUMENT", `.${extension} does not support ${codec}. Use ${supported.join(", ")}`);
  }
  const settings = VIDEO_ENCODERS[codec];
  ffmpeg.requireEncoder(settings.encoder);
  const crf = options.crf ?? settings.crf[options.quality];
  if (codec === "h264" || codec === "h265") {
    if (crf > 51) throw new MediaError("INVALID_ARGUMENT", `${codec} accepts a crf from 0 to 51`);
  }
  return [
    "-c:v", settings.encoder, ...settings.args, "-crf", String(crf), "-pix_fmt", "yuv420p",
    // Apple players need this tag to recognise HEVC.
    ...(codec === "h265" && extension !== "mkv" ? ["-tag:v", "hvc1"] : []),
    ...ffmpeg.threadArgs,
  ];
}

/** libopus rejects several surround layouts, so anything above stereo is downmixed. */
function opusDownmix(encoder: string, channels: number): string[] {
  return encoder === "libopus" && channels > 2 ? ["-ac", "2"] : [];
}

export function audioArgs(
  ffmpeg: Ffmpeg,
  extension: string,
  options: { codec?: AudioCodec | undefined; bitrate?: number | undefined; channels?: number },
): string[] {
  const supported = container(extension).audio;
  const codec = options.codec ?? supported[0]!;
  if (!supported.includes(codec)) {
    throw new MediaError("INVALID_ARGUMENT", `.${extension} does not support ${codec}. Use ${supported.join(", ")}`);
  }
  const encoder = AUDIO_ENCODERS[codec];
  ffmpeg.requireEncoder(encoder);
  return ["-c:a", encoder, "-b:a", `${options.bitrate ?? 160}k`, ...opusDownmix(encoder, options.channels ?? 2)];
}

export function audioFileArgs(
  ffmpeg: Ffmpeg,
  extension: string,
  options: { bitrate?: number | undefined; channels?: number } = {},
): string[] {
  const encoder = AUDIO_FILES[extension];
  if (!encoder) throw new MediaError("INVALID_ARGUMENT", `.${extension} is not a supported audio format`);
  ffmpeg.requireEncoder(encoder);
  const lossless = extension === "wav" || extension === "flac";
  if (lossless && options.bitrate !== undefined) {
    throw new MediaError("INVALID_ARGUMENT", `audio_bitrate_kbps does not apply to .${extension}`);
  }
  return [
    "-vn", "-c:a", encoder,
    ...(lossless ? [] : ["-b:a", `${options.bitrate ?? 192}k`]),
    ...opusDownmix(encoder, options.channels ?? 2),
  ];
}

export function maxChannels(info: MediaInfo): number {
  return Math.max(2, ...info.streams.map((stream) => stream.channels ?? 0));
}

export function muxArgs(extension: string): string[] {
  return ["mp4", "mov", "m4a"].includes(extension) ? ["-movflags", "+faststart"] : [];
}

/** Video and audio codecs for a video file that keeps every audio track of `info`. */
export function videoFileCodecs(ffmpeg: Ffmpeg, info: MediaInfo, extension: string, quality: Quality): string[] {
  return [
    ...videoArgs(ffmpeg, extension, { quality }),
    ...(audioOf(info) ? audioArgs(ffmpeg, extension, { channels: maxChannels(info) }) : []),
  ];
}

/** Maps and codecs to re-encode input 0 into the requested extension. */
export function reencodeArgs(ffmpeg: Ffmpeg, info: MediaInfo, extension: string, quality: Quality): string[] {
  if (!isVideoExtension(extension)) {
    const audio = requireAudio(info);
    return ["-map", `0:${audio.index}`, ...audioFileArgs(ffmpeg, extension, { channels: audio.channels ?? 2 })];
  }
  return [
    "-map", `0:${requireVideo(info).index}`, "-map", "0:a?",
    ...videoFileCodecs(ffmpeg, info, extension, quality),
  ];
}
