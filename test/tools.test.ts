import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Client } from "@modelcontextprotocol/client";
import type { MediaInfo } from "../src/ffmpeg.ts";
import type { JobView } from "../src/jobs.ts";
import { call, complete, connectStdio, ffmpeg, makeVideo, stagedFiles, tempDir } from "./helpers.ts";

const dir = tempDir();
const at = (name: string): string => join(dir.path, name);
let client: Client;
let filters: Record<string, boolean>;

function near(actual: number | null | undefined, expected: number, tolerance = 0.15): void {
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) <= tolerance,
    `expected about ${expected}, got ${actual}`,
  );
}

function stream(job: JobView, type: string) {
  return job.output?.streams.find((entry) => entry.type === type);
}

before(async () => {
  makeVideo(at("main.mp4"));
  makeVideo(at("silent.mp4"), { duration: 2, size: "200x300", rate: 30, audio: false });
  makeVideo(at("long.mp4"), { duration: 120, size: "1280x720" });
  ffmpeg("-f", "lavfi", "-i", "sine=frequency=880:d=1", at("tone.wav"));
  ffmpeg("-f", "lavfi", "-i", "anullsrc=d=2", at("quiet.wav"));
  ffmpeg("-f", "lavfi", "-i", "color=red@0.5:s=100x50,format=rgba", "-frames:v", "1", "-update", "1", at("logo.png"));
  ffmpeg(
    "-f", "lavfi", "-i", "color=black:d=1:s=160x120:r=25", "-f", "lavfi", "-i", "color=white:d=1:s=160x120:r=25",
    "-f", "lavfi", "-i", "anullsrc=d=1:r=48000:cl=mono", "-f", "lavfi", "-i", "sine=d=1:r=48000",
    "-filter_complex", "[0:v][2:a][1:v][3:a]concat=n=2:v=1:a=1[v][a]", "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", at("events.mp4"),
  );
  ffmpeg("-display_rotation", "90", "-i", at("main.mp4"), "-c", "copy", at("rotated.mp4"));
  ffmpeg("-i", at("tone.wav"), "-i", at("logo.png"), "-map", "0", "-map", "1", "-c:v", "png",
    "-disposition:v", "attached_pic", at("cover.mp3"));
  writeFileSync(at("sub.srt"), "1\n00:00:00,500 --> 00:00:02,000\nHello 你好\n");
  client = await connectStdio([dir.path], { FFMPEG_MCP_MAX_CONCURRENT_JOBS: "1" });
  filters = (await call(client, "get_capabilities")).data?.filters as Record<string, boolean>;
});

after(async () => {
  await client.close();
  assert.deepEqual(stagedFiles(dir.path), []);
  dir.remove();
});

describe("protocol", () => {
  test("lists documented tools with output schemas and annotations", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "add_audio", "add_subtitles", "add_text", "adjust_audio", "analyze_media", "cancel_job", "compress_to_size",
      "concat_media", "convert_media", "create_contact_sheet", "create_gif", "extract_audio", "extract_frame",
      "get_capabilities", "job_status", "list_files", "list_jobs", "overlay_media", "probe_media",
      "transform_video", "trim_media", "view_frames",
    ]);
    for (const tool of tools) {
      assert.ok(tool.description && tool.annotations, tool.name);
      if (tool.name !== "view_frames") assert.ok(tool.outputSchema, tool.name);
    }
  });

  test("works with clients that use the 2025 protocol", async () => {
    const legacy = await connectStdio([dir.path], {}, "legacy");
    try {
      const result = await call(legacy, "probe_media", { input_path: "main.mp4" });
      assert.equal(result.isError, false);
      assert.match(legacy.getNegotiatedProtocolVersion() ?? "", /^2025/);
      assert.match(client.getNegotiatedProtocolVersion() ?? "", /^2026/);
    } finally {
      await legacy.close();
    }
  });

  test("rejects unknown arguments", async () => {
    const result = await call(client, "probe_media", { input_path: "main.mp4", args: "-f lavfi" });
    assert.equal(result.isError, true);
  });
});

describe("inspecting", () => {
  test("probe_media", async () => {
    const info = (await call(client, "probe_media", { input_path: "main.mp4" })).data as unknown as MediaInfo;
    near(info.duration_seconds, 3);
    assert.equal(info.streams.length, 2);
    assert.equal(info.streams[0]?.frame_rate, 25);
  });

  test("probe_media reports the displayed size of rotated video", async () => {
    const info = (await call(client, "probe_media", { input_path: "rotated.mp4" })).data as unknown as MediaInfo;
    assert.deepEqual([info.streams[0]?.width, info.streams[0]?.height], [240, 320]);
  });

  test("list_files", async () => {
    writeFileSync(at(".hidden"), "x");
    const result = await call(client, "list_files", { limit: 2 });
    const entries = result.data?.entries as Array<{ name: string }>;
    assert.equal(entries.length, 2);
    assert.ok((result.data?.total as number) > 5);
    assert.ok(!result.text.includes(".hidden"));
  });

  test("view_frames returns JPEG images", async () => {
    const result = await call(client, "view_frames", { input_path: "main.mp4" });
    const images = result.content.filter((block) => block.type === "image");
    assert.equal(images.length, 3);
    assert.equal(Buffer.from(images[0]?.data ?? "", "base64").readUInt16BE(0), 0xffd8);
    const late = await call(client, "view_frames", { input_path: "main.mp4", timestamps: [99] });
    assert.match(late.text, /no video frame/);
  });

  test("analyze_media", async () => {
    const job = await complete(client, "analyze_media", {
      input_path: "events.mp4",
      checks: ["silence", "black", "scenes", "loudness"],
    });
    const data = job.data as Record<string, { total: number; events: Array<Record<string, number>> }>;
    assert.equal(data.silence?.total, 1);
    near(data.silence?.events[0]?.end, 1);
    near(data.black?.events[0]?.end, 1);
    assert.equal(data.scenes?.total, 1);
    near(data.scenes?.events[0]?.time, 1);
    const loudness = job.data?.loudness as { integrated_lufs: number };
    assert.ok(loudness.integrated_lufs < 0);
  });

  test("extract_frame and create_contact_sheet", async () => {
    for (const extension of ["jpg", "png"]) {
      const frame = await complete(client, "extract_frame", {
        input_path: "main.mp4", timestamp: 1, output_path: `frame.${extension}`,
      });
      assert.equal(stream(frame, "video")?.width, 320);
    }
    const sheet = await complete(client, "create_contact_sheet", {
      input_path: "main.mp4", columns: 3, rows: 2, tile_width: 100, output_path: "sheet.jpg",
    });
    assert.equal(stream(sheet, "video")?.width, 100 * 3 + 4 * 4);
  });
});

describe("editing video", () => {
  const codecs: Array<[string, string, string]> = [
    ["mp4", "auto", "h264"], ["mp4", "h265", "hevc"], ["mkv", "av1", "av1"], ["webm", "auto", "vp9"],
    ["mov", "copy", "h264"],
  ];
  for (const [extension, codec, expected] of codecs) {
    test(`convert_media to ${extension} with ${codec}`, async () => {
      const job = await complete(client, "convert_media", {
        input_path: "main.mp4", video_codec: codec, quality: "small", output_path: `${codec}.${extension}`,
      });
      assert.equal(stream(job, "video")?.codec, expected);
      assert.ok(stream(job, "audio"));
      near(job.output?.duration_seconds, 3);
    });
  }

  test("convert_media checks codecs and can remove audio", async () => {
    const bad = await call(client, "convert_media", {
      input_path: "main.mp4", video_codec: "h264", output_path: "bad.webm",
    });
    assert.match(bad.text, /INVALID_ARGUMENT.*does not support h264/);
    const muted = await complete(client, "convert_media", {
      input_path: "main.mp4", audio_codec: "none", output_path: "muted.mp4",
    });
    assert.equal(stream(muted, "audio"), undefined);
  });

  test("trim_media", async () => {
    const accurate = await complete(client, "trim_media", {
      input_path: "main.mp4", start_seconds: 0.5, end_seconds: 1.5, output_path: "trimmed.mp4",
    });
    near(accurate.output?.duration_seconds, 1);
    const fast = await complete(client, "trim_media", {
      input_path: "main.mp4", end_seconds: 1, mode: "fast", output_path: "fast.mp4",
    });
    near(fast.output?.duration_seconds, 1);
    const audio = await complete(client, "trim_media", {
      input_path: "tone.wav", start_seconds: 0.5, output_path: "trimmed.mp3",
    });
    near(audio.output?.duration_seconds, 0.5);
    const late = await call(client, "trim_media", {
      input_path: "main.mp4", start_seconds: 10, output_path: "late.mp4",
    });
    assert.match(late.text, /INVALID_ARGUMENT/);
  });

  const fits: Array<[string, number, number]> = [
    ["contain", 100, 76], ["pad", 100, 100], ["cover", 100, 100], ["stretch", 100, 100],
  ];
  for (const [fit, width, height] of fits) {
    test(`transform_video with ${fit}`, async () => {
      const job = await complete(client, "transform_video", {
        input_path: "main.mp4", width: 100, height: 100, fit, output_path: `${fit}.mp4`,
      });
      assert.deepEqual([stream(job, "video")?.width, stream(job, "video")?.height], [width, height]);
    });
  }

  test("transform_video combines changes", async () => {
    const job = await complete(client, "transform_video", {
      input_path: "main.mp4",
      crop: { x: 10, y: 10, width: 200, height: 100 },
      rotate: 90, flip: "horizontal", width: 50, speed: 2, fps: 10,
      output_path: "combined.mp4",
    });
    const video = stream(job, "video");
    assert.deepEqual([video?.width, video?.height, video?.frame_rate], [50, 100, 10]);
    near(job.output?.duration_seconds, 1.5, 0.2);

    const slow = await complete(client, "transform_video", {
      input_path: "main.mp4", speed: 0.25, output_path: "slow.mp4",
    });
    near(slow.output?.duration_seconds, 12, 0.3);
    const outside = await call(client, "transform_video", {
      input_path: "main.mp4", crop: { x: 300, y: 0, width: 100, height: 100 }, output_path: "outside.mp4",
    });
    assert.match(outside.text, /outside the 320x240/);
  });

  test("compress_to_size stays under the limit", async () => {
    const job = await complete(client, "compress_to_size", {
      input_path: "main.mp4", max_size_mb: 0.1, max_height: 120, output_path: "compressed.mp4",
    });
    assert.ok(statSync(at("compressed.mp4")).size <= 100_000);
    assert.equal(stream(job, "video")?.height, 120);
    const impossible = await call(client, "compress_to_size", {
      input_path: "long.mp4", max_size_mb: 0.1, output_path: "impossible.mp4",
    });
    assert.match(impossible.text, /too small.*Use at least about/);
  });

  test("create_gif", async () => {
    const job = await complete(client, "create_gif", {
      input_path: "main.mp4", duration_seconds: 1, width: 100, output_path: "clip.gif",
    });
    assert.equal(job.output?.format, "gif");
    assert.equal(stream(job, "video")?.width, 100);
    near(job.output?.duration_seconds, 1, 0.2);
  });
});

describe("editing audio", () => {
  for (const extension of ["mp3", "m4a", "wav", "flac", "opus", "ogg"]) {
    test(`extract_audio to ${extension}`, async () => {
      const job = await complete(client, "extract_audio", {
        input_path: "main.mp4", channels: 1, output_path: `audio.${extension}`,
      });
      assert.equal(job.output?.streams.length, 1);
      assert.equal(stream(job, "audio")?.channels, 1);
      near(job.output?.duration_seconds, 3);
    });
  }

  test("ignores cover art", async () => {
    const job = await complete(client, "extract_audio", {
      input_path: "cover.mp3", sample_rate: 16000, output_path: "speech.wav",
    });
    assert.equal(stream(job, "audio")?.sample_rate, 16000);
    const frames = await call(client, "view_frames", { input_path: "cover.mp3" });
    assert.match(frames.text, /No video stream/);
  });

  test("adjust_audio reaches the target loudness and keeps the video", async () => {
    const job = await complete(client, "adjust_audio", {
      input_path: "main.mp4", target_lufs: -16, fade_in_seconds: 0.1, fade_out_seconds: 0.1,
      output_path: "normalized.mp4",
    });
    assert.equal(stream(job, "video")?.codec, "h264");
    assert.ok(job.data?.loudness_before);
    const check = await complete(client, "analyze_media", { input_path: "normalized.mp4", checks: ["loudness"] });
    near((check.data?.loudness as { integrated_lufs: number }).integrated_lufs, -16, 1);
  });

  test("adjust_audio explains that silence can't be normalized", async () => {
    const result = await call(client, "adjust_audio", {
      input_path: "quiet.wav", target_lufs: -16, output_path: "quiet-out.wav",
    });
    assert.equal(result.isError, true);
    assert.match(result.text, /silent/);
    assert.ok(!existsSync(at("quiet-out.wav")));
  });

  test("add_audio keeps the length of the video", async () => {
    const cases = [
      { name: "mixed", input_path: "main.mp4", mode: "mix", loop: true },
      { name: "replaced", input_path: "main.mp4", mode: "replace", loop: false },
      { name: "added", input_path: "silent.mp4", mode: "mix", loop: false },
    ];
    for (const { name, ...args } of cases) {
      const job = await complete(client, "add_audio", {
        ...args, audio_path: "tone.wav", audio_volume_db: -10, output_path: `${name}.mp4`,
      });
      near(job.output?.duration_seconds, args.input_path === "main.mp4" ? 3 : 2);
      near(stream(job, "audio")?.duration_seconds, args.input_path === "main.mp4" ? 3 : 2);
    }
  });
});

describe("combining", () => {
  test("concat_media joins different videos, including one without sound", async () => {
    const job = await complete(client, "concat_media", {
      input_paths: ["main.mp4", "silent.mp4", "main.mp4"], output_path: "joined.mp4",
    });
    near(job.output?.duration_seconds, 8, 0.2);
    near(stream(job, "audio")?.duration_seconds, 8, 0.2);
    assert.deepEqual([stream(job, "video")?.width, stream(job, "video")?.height], [320, 240]);
  });

  test("concat_media crossfades", async () => {
    const job = await complete(client, "concat_media", {
      input_paths: ["main.mp4", "silent.mp4", "main.mp4"], crossfade_seconds: 0.5, output_path: "crossfaded.mp4",
    });
    near(job.output?.duration_seconds, 7, 0.2);
    near(stream(job, "audio")?.duration_seconds, 7, 0.2);
  });

  test("concat_media joins audio files", async () => {
    const job = await complete(client, "concat_media", {
      input_paths: ["tone.wav", "quiet.wav"], output_path: "joined.mp3",
    });
    near(job.output?.duration_seconds, 3);
  });

  test("overlay_media", async () => {
    for (const overlay of ["logo.png", "long.mp4"]) {
      const job = await complete(client, "overlay_media", {
        input_path: "main.mp4", overlay_path: overlay, opacity: 0.5, start_seconds: 1, end_seconds: 2,
        output_path: `overlay-${overlay.split(".")[0]}.mp4`,
      });
      near(job.output?.duration_seconds, 3);
      assert.ok(stream(job, "audio"));
    }
  });

  for (const [extension, codec] of [["mp4", "mov_text"], ["mkv", "subrip"]]) {
    test(`add_subtitles as a ${extension} track`, async () => {
      const job = await complete(client, "add_subtitles", {
        input_path: "main.mp4", subtitle_path: "sub.srt", language: "chi", output_path: `subtitled.${extension}`,
      });
      assert.equal(stream(job, "subtitle")?.codec, codec);
      assert.equal(stream(job, "subtitle")?.language, "chi");
    });
  }

  // These need optional FFmpeg filters. CI sets REQUIRE_FULL_FFMPEG so they can't be skipped there.
  const missing = (filter: string): boolean => !filters[filter] && !process.env.REQUIRE_FULL_FFMPEG;

  test("add_subtitles burned into the picture", async (t) => {
    const args = {
      input_path: "main.mp4", subtitle_path: "sub.srt", mode: "burn", font_name: "DejaVu Sans", font_size: 30,
      output_path: "burned.mp4",
    };
    if (missing("subtitles")) {
      assert.match((await call(client, "add_subtitles", args)).text, /UNSUPPORTED/);
      t.skip("this FFmpeg has no subtitles filter");
      return;
    }
    const job = await complete(client, "add_subtitles", args);
    assert.equal(stream(job, "subtitle"), undefined);
  });

  test("add_text draws special characters literally", async (t) => {
    const args = {
      input_path: "main.mp4", text: "100% it's: [a],b;\\ %{pts}\n第二行", start_seconds: 0.5, end_seconds: 2,
      color: "#ffcc00", output_path: "text.mp4",
    };
    if (missing("drawtext")) {
      assert.match((await call(client, "add_text", args)).text, /UNSUPPORTED/);
      t.skip("this FFmpeg has no drawtext filter");
      return;
    }
    near((await complete(client, "add_text", args)).output?.duration_seconds, 3);
  });
});

describe("safety", () => {
  test("playlists can't be used to reach other files", async () => {
    const outside = tempDir();
    try {
      makeVideo(join(outside.path, "secret.mp4"), { duration: 1 });
      ffmpeg("-i", join(outside.path, "secret.mp4"), "-c", "copy", join(outside.path, "secret.ts"));
      writeFileSync(at("concat.mp4"), `ffconcat version 1.0\nfile '${join(outside.path, "secret.mp4")}'\n`);
      const playlist =
        `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${join(outside.path, "secret.ts")}\n#EXT-X-ENDLIST\n`;
      writeFileSync(at("list.m3u8"), playlist);
      writeFileSync(at("list.srt"), playlist);
      for (const name of ["concat.mp4", "list.m3u8"]) {
        const result = await call(client, "probe_media", { input_path: name });
        assert.match(result.text, /FFMPEG_FAILED/, name);
      }
      const subtitles = await call(client, "add_subtitles", {
        input_path: "main.mp4", subtitle_path: "list.srt", output_path: "stolen.mp4",
      });
      assert.equal(subtitles.isError, true);
      assert.ok(!existsSync(at("stolen.mp4")));
    } finally {
      outside.remove();
    }
  });

  test("images that decode to enormous pictures are refused", async () => {
    ffmpeg("-f", "lavfi", "-i", "color=black:s=16000x9000", "-frames:v", "1", "-update", "1", at("bomb.png"));
    const result = await call(client, "view_frames", { input_path: "bomb.png" });
    assert.equal(result.isError, true);
  });

  test("awkward filenames are treated as plain files", async () => {
    mkdirSync(at("odd 100% [dir]"));
    const name = "odd 100% [dir]/-i it's:a,b;c.mp4";
    makeVideo(at(name), { duration: 1 });
    const job = await complete(client, "convert_media", {
      input_path: name, output_path: "odd 100% [dir]/-y out'put.mp4",
    });
    assert.equal(job.output?.path, at("odd 100% [dir]/-y out'put.mp4"));
  });

  test("existing files are kept", async () => {
    const before = statSync(at("silent.mp4")).mtimeMs;
    const exists = await call(client, "convert_media", { input_path: "main.mp4", output_path: "silent.mp4" });
    assert.match(exists.text, /ALREADY_EXISTS/);
    const overwrite = await call(client, "convert_media", {
      input_path: "main.mp4", output_path: "silent.mp4", overwrite: true,
    });
    assert.match(overwrite.text, /ACCESS_DENIED/);
    assert.equal(statSync(at("silent.mp4")).mtimeMs, before);
  });

  test("a failed job leaves nothing behind", async () => {
    const result = await call(client, "convert_media", {
      input_path: "main.mp4", video_codec: "copy", output_path: "failed.webm",
    });
    assert.equal(result.isError, true);
    assert.equal((result.data as unknown as JobView).error?.code, "FFMPEG_FAILED");
    assert.ok(!existsSync(at("failed.webm")));
    assert.deepEqual(stagedFiles(dir.path), []);
  });
});

describe("background jobs", () => {
  const slow = (output: string) => ({
    input_path: "long.mp4", video_codec: "h265", quality: "high", output_path: output,
  });

  test("can be followed, listed and cancelled", async () => {
    const started = (await call(client, "convert_media", { ...slow("background.mp4"), wait_seconds: 0 }))
      .data as unknown as JobView;
    assert.ok(["queued", "running"].includes(started.status));
    const status = await call(client, "job_status", { job_id: started.job_id, wait_seconds: 1 });
    assert.equal(status.data?.status, "running");
    const listed = await call(client, "list_jobs", { status: "running" });
    assert.ok(listed.text.includes(started.job_id));

    const cancelled = await call(client, "cancel_job", { job_id: started.job_id });
    assert.equal(cancelled.data?.status, "cancelled");
    assert.equal(cancelled.isError, false);
    assert.ok(!existsSync(at("background.mp4")));
    assert.deepEqual(stagedFiles(dir.path), []);
  });

  test("report progress, and stop when the caller cancels the request", async () => {
    const controller = new AbortController();
    const progress: number[] = [];
    const request = client.callTool(
      { name: "convert_media", arguments: slow("abandoned.mp4") },
      {
        signal: controller.signal,
        onprogress: (update) => {
          progress.push(update.progress);
          controller.abort();
        },
      },
    );
    await assert.rejects(request);
    assert.ok(progress.length > 0);
    const jobs = (await call(client, "list_jobs", { limit: 1 })).data?.jobs as JobView[];
    const final = await call(client, "job_status", { job_id: jobs[0]!.job_id, wait_seconds: 10 });
    assert.equal(final.data?.status, "cancelled");
    assert.deepEqual(stagedFiles(dir.path), []);
  });

  test("unknown jobs are reported", async () => {
    const result = await call(client, "job_status", { job_id: "00000000-0000-4000-8000-000000000000" });
    assert.match(result.text, /NOT_FOUND/);
  });

  test("closing the client stops FFmpeg and removes unfinished output", async () => {
    const temporary = await connectStdio([dir.path]);
    const started = await call(temporary, "convert_media", { ...slow("orphan.mp4"), wait_seconds: 1 });
    assert.equal(started.data?.status, "running");
    assert.equal(stagedFiles(dir.path).length, 1);
    await temporary.close();
    for (let i = 0; i < 50 && stagedFiles(dir.path).length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(stagedFiles(dir.path), []);
    assert.ok(!existsSync(at("orphan.mp4")));
  });
});
