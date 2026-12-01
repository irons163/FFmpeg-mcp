import { MediaError } from "../errors.ts";
import { type ExecOptions, type Ffmpeg, inputArgs } from "../ffmpeg.ts";

export interface Loudness {
  integrated_lufs: number | null;
  true_peak_dbtp: number | null;
  loudness_range_lu: number | null;
  threshold_lufs: number | null;
  /** Needed by the second loudnorm pass. */
  target_offset: number | null;
}

export interface LoudnessTarget {
  lufs: number;
  truePeak: number;
}

export function loudnormFilter(target: LoudnessTarget): string {
  return `loudnorm=I=${target.lufs}:TP=${target.truePeak}:LRA=11`;
}

/** First loudnorm pass. Values are null when the audio is silent. */
export async function measureLoudness(
  ffmpeg: Ffmpeg,
  input: string,
  stream: number,
  options: Pick<ExecOptions, "signal" | "duration" | "onProgress">,
  target: LoudnessTarget = { lufs: -16, truePeak: -1.5 },
): Promise<Loudness> {
  ffmpeg.requireFilter("loudnorm");
  const result = await ffmpeg.exec(
    [
      ...inputArgs(input), "-map", `0:${stream}`,
      "-af", `${loudnormFilter(target)}:print_format=json`, "-f", "null", "-",
    ],
    { ...options, onLog: () => {} },
  );
  const json = /\{\s*"input_i"[\s\S]*?\}/.exec(result.stderr);
  if (!json) throw new MediaError("FFMPEG_FAILED", "FFmpeg returned no loudness measurement");
  const raw = JSON.parse(json[0]) as Record<string, string>;
  const value = (key: string): number | null => {
    const parsed = Number(raw[key]);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    integrated_lufs: value("input_i"),
    true_peak_dbtp: value("input_tp"),
    loudness_range_lu: value("input_lra"),
    threshold_lufs: value("input_thresh"),
    target_offset: value("target_offset"),
  };
}
