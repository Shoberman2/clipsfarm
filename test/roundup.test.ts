import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRoundup, joinParts, concatLine, roundupSidecar, startOffsets, validateRoundup, MAX_ROUNDUP_SEC, type RoundupJob } from "../src/roundup.js";
import { renderSourceLabel, renderViral } from "../src/viral.js";
import type { ClipJob, ClipResult } from "../src/core.js";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const skip = !hasFfmpeg && "ffmpeg or ffprobe not installed";

const seg = (start: string | number = 0, end: string | number = 10, extra = {}) => ({ url: "https://youtu.be/x", start, end, ...extra });
const job = (n: number, extra: Partial<RoundupJob> = {}): RoundupJob => ({ title: "One header", segments: Array.from({ length: n }, () => seg()), ...extra });

// ---------- validation ----------

test("validateRoundup: segment count, title, lengths", () => {
  assert.doesNotThrow(() => validateRoundup(job(2)));
  assert.doesNotThrow(() => validateRoundup(job(12, { segments: Array.from({ length: 12 }, () => seg(0, 10)) })));
  assert.throws(() => validateRoundup(job(1)), /2 to 12 segments; this one has 1/);
  assert.throws(() => validateRoundup(job(13)), /2 to 12 segments; this one has 13/);
  assert.throws(() => validateRoundup(job(3, { title: "  " })), /needs a title/);
  assert.throws(() => validateRoundup({ segments: [seg(), seg()] } as unknown as RoundupJob), /needs a title/);
});

test("validateRoundup: names the bad segment and caps the total at 180 s", () => {
  assert.throws(() => validateRoundup({ title: "t", segments: [seg(), seg(20, 10)] }), /Segment 2: end \(10\) must be after start \(20\)/);
  assert.throws(() => validateRoundup({ title: "t", segments: [seg(), seg("1:xx", 20)] }), /Segment 2: Invalid timestamp/);
  assert.throws(() => validateRoundup({ title: "t", segments: [seg(), seg("now", -60)] }), /Segment 2: roundups take times within a video/);
  assert.throws(() => validateRoundup({ title: "t", segments: [{ url: "", start: 0, end: 5 }, seg()] }), /Segment 1 has no url/);
  const long = (n: number) => Array.from({ length: n }, () => seg(0, 60));
  assert.doesNotThrow(() => validateRoundup({ title: "t", segments: long(3) })); // exactly 180
  assert.equal(MAX_ROUNDUP_SEC, 180);
  assert.throws(() => validateRoundup({ title: "t", segments: [...long(3), seg(0, 1)] }), /add up to 181s; a roundup can be at most 180s/);
  // Negative ("from the end") times can't be summed before the cut, so they pass here.
  assert.doesNotThrow(() => validateRoundup({ title: "t", segments: [seg(-30, -10), seg(0, 5)] }));
});

// ---------- offsets, credits, join list ----------

test("startOffsets: each part starts where the previous one ended", () => {
  assert.deepEqual(startOffsets([8, 12.5, 6]), [0, 8, 20.5]);
  assert.deepEqual(startOffsets([]), []);
});

test("roundupSidecar: description, blank line, one credit per part in play order", () => {
  const mk = (title: string, channel: string, id: string, at: number) => ({
    job: { url: `https://youtu.be/${id}`, start: at, end: at + 10 } as ClipJob,
    videoTitle: title,
    videoChannel: channel,
    videoId: id,
    sourceStart: at,
  });
  const text = roundupSidecar("  Three launches.  ", [mk("Artemis I", "NASA", "aaa", 53.4), mk("Mars   Landing", "NASA JPL", "bbb", 182)]);
  assert.equal(
    text,
    'Three launches.\n\nSource: "Artemis I" by NASA https://www.youtube.com/watch?v=aaa&t=53s\nSource: "Mars Landing" by NASA JPL https://www.youtube.com/watch?v=bbb&t=182s\n',
  );
});

test("concatLine quotes the path and uses forward slashes", () => {
  assert.equal(concatLine("/tmp/a b/it's.mp4"), "file '/tmp/a b/it'\\''s.mp4'");
  assert.equal(concatLine("C:\\Temp\\p0.mp4"), "file 'C:/Temp/p0.mp4'");
});

// ---------- the source label ----------

function pngSize(buf: Buffer) {
  assert.equal(buf.subarray(1, 4).toString(), "PNG");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test("renderSourceLabel: a 52 px tall chip that fits its text", () => {
  const chip = renderSourceLabel("NASA", 648)!;
  assert.deepEqual(pngSize(chip.png), { width: chip.width, height: 52 });
  assert.ok(chip.width > 80 && chip.width < 200, `width ${chip.width}`);
  const longer = renderSourceLabel("NASA Goddard Space Flight Center", 648)!;
  assert.ok(longer.width > chip.width);
});

test("renderSourceLabel: long names are cut with an ellipsis within 60% of the frame", () => {
  const maxW = Math.round(1080 * 0.6);
  const chip = renderSourceLabel("An extremely long channel name that goes on and on and on forever and ever", maxW)!;
  assert.ok(chip.width <= maxW, `${chip.width} > ${maxW}`);
  assert.deepEqual(pngSize(chip.png), { width: chip.width, height: 52 });
  assert.ok(chip.width > maxW - 60, "uses most of the room");
  assert.equal(renderSourceLabel("", maxW), undefined);
  assert.equal(renderSourceLabel("   ", maxW), undefined);
});

// ---------- renderViral: unchanged without a label ----------

function makeSource(dir: string, name: string, args: string[]) {
  const file = path.join(dir, name);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args, file]);
  return file;
}

/** ffmpeg arguments renderViral would run, with the temp dir hidden. */
async function recordArgs(src: string, dir: string, opts: Parameters<typeof renderViral>[3]) {
  let args: string[] = [];
  await renderViral(src, path.join(dir, "o.mp4"), [{ start: 0.2, end: 0.5, text: "hi" }], opts, async (_cmd, a) => {
    args = a;
    writeFileSync(a[a.length - 1], "");
    return "";
  });
  return args.map((a) => a.replace(/clipsfarm-viral-[A-Za-z0-9]+/g, "<tmp>").split(dir).join("<dir>"));
}
const filterOf = (args: string[]) => args[args.indexOf("-filter_complex") + 1];

test("renderViral without sourceLabel builds exactly the filter graph it always did", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-rt-"));
  const src = makeSource(dir, "src.mp4", ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=2", "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest"]);
  // Recorded from the code before roundups existed.
  const golden = {
    fit: "[0:v]fps=30,scale=1080:608,setsar=1,pad=1080:1920:0:588:color=0x000000[v0];[v0][1:v]overlay=0:364:shortest=1[v1];[2:v]format=rgba[cap];[v1][cap]overlay=0:1196:eof_action=pass[v2];[v2]format=yuv420p[out]",
    blur: "[0:v]fps=30,split=2[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=12,scale=1080:1920,eq=brightness=-0.2[bg];[b]scale=1080:608[fg];[bg][fg]overlay=0:588,setsar=1[v0];[v0][1:v]overlay=0:364:shortest=1[v1];[2:v]format=rgba[cap];[v1][cap]overlay=0:1196:eof_action=pass[v2];[v2]format=yuv420p[out]",
    stack:
      "[0:v]fps=30,split=2[a][c];[a]scale=1080:608,setsar=1,pad=1080:1920:0:324:color=0x000000[base];[c]crop=462:396:'410':'122',scale=1080:922:flags=lanczos,setsar=1[close];[base][close]overlay=0:938,setsar=1[v0];[v0][1:v]overlay=0:100:shortest=1[v1];[2:v]format=rgba[cap];[v1][cap]overlay=0:755:eof_action=pass[v2];[v2]format=yuv420p[out]",
  };
  const cases = {
    fit: { title: "A header" },
    blur: { title: "A header", background: "blur" },
    stack: { title: "A header", layout: "stack" as const, focus: "center" as const },
  };
  for (const [name, opts] of Object.entries(cases)) {
    const plain = await recordArgs(src, dir, opts);
    assert.equal(filterOf(plain), golden[name as keyof typeof golden], name);
    assert.equal(plain.filter((a) => a === "-i").length, 3);
    // Unset and empty labels change nothing at all.
    assert.deepEqual(await recordArgs(src, dir, { ...opts, sourceLabel: undefined }), plain);
    assert.deepEqual(await recordArgs(src, dir, { ...opts, sourceLabel: "" }), plain);
    assert.deepEqual(await recordArgs(src, dir, { ...opts, normalizeAudio: false }), plain);
  }
});

test("renderViral with sourceLabel adds one overlay inset 20 px in the corner of the video frame (fit and stack)", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-rt-"));
  const src = makeSource(dir, "src.mp4", ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=2", "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest"]);
  const fit = await recordArgs(src, dir, { title: "A header", sourceLabel: "NASA" });
  assert.equal(fit.filter((a) => a === "-i").length, 4);
  // Video frame top is 588 in this layout: the chip sits at x 20, y 608. The captions move to input 3.
  assert.match(filterOf(fit), /\[v1\]\[2:v\]overlay=20:608:shortest=1\[v2\];\[3:v\]format=rgba\[cap\];\[v2\]\[cap\]overlay=0:1196/);
  const stack = await recordArgs(src, dir, { title: "A header", sourceLabel: "NASA", layout: "stack", focus: "center" });
  assert.match(filterOf(stack), /\[v1\]\[2:v\]overlay=20:344:shortest=1\[v2\]/); // stack: full-frame panel top 324 + 20
  // A tall source: the chip follows the frame, which is narrower than the canvas.
  const tall = makeSource(dir, "tall.mp4", ["-f", "lavfi", "-i", "testsrc2=size=540x960:rate=30:duration=2", "-c:v", "libx264", "-preset", "ultrafast"]);
  assert.match(filterOf(await recordArgs(tall, dir, { sourceLabel: "NASA" })), /overlay=20:20:shortest=1/);
});

test("renderViral normalizeAudio: AAC 48 kHz stereo, and a silent track when the source has none", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-rt-"));
  const silent = makeSource(dir, "silent.mp4", ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=30:duration=2", "-c:v", "libx264", "-preset", "ultrafast"]);
  const args = await recordArgs(silent, dir, { title: "H", normalizeAudio: true });
  assert.ok(args.join(" ").includes("-f lavfi -i anullsrc=r=48000:cl=stereo"));
  assert.ok(args.join(" ").includes("-map 3:a -c:a aac"));
  const without = await recordArgs(silent, dir, { title: "H" });
  assert.ok(!without.includes("-map") || !without.join(" ").includes(":a "));
});

// ---------- end to end: three odd parts, joined ----------

function probeAll(file: string) {
  const { streams, format } = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels:format=duration", "-of", "json", file]).toString(),
  );
  const v = streams.find((s: { codec_type: string }) => s.codec_type === "video");
  const a = streams.find((s: { codec_type: string }) => s.codec_type === "audio");
  return { v, a, duration: Number(format.duration) };
}

function syntheticSources(dir: string) {
  const enc = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
  return [
    // widescreen, 25 fps, stereo
    makeSource(dir, "a.mp4", ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25:duration=2.4", "-f", "lavfi", "-i", "sine=frequency=440:duration=2.4", ...enc, "-c:a", "aac", "-ac", "2", "-shortest"]),
    // tall, 24 fps, mono 22.05 kHz
    makeSource(dir, "b.mp4", ["-f", "lavfi", "-i", "testsrc2=size=540x960:rate=24:duration=3", "-f", "lavfi", "-i", "sine=frequency=660:duration=3", ...enc, "-c:a", "aac", "-ac", "1", "-ar", "22050", "-shortest"]),
    // 4:3, 30 fps, no audio at all
    makeSource(dir, "c.mp4", ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=30:duration=2", ...enc]),
  ];
}

const fakeCut = (files: string[], failAt?: number) => async (j: ClipJob): Promise<ClipResult> => {
  const i = files.findIndex((f, k) => j.url.endsWith(`/v${k}`) && f);
  if (i === failAt) return { ok: false, job: j, error: "HTTP 429 from the fake", elapsedMs: 1 };
  return {
    ok: true,
    job: j,
    path: files[i],
    durationSec: 2,
    elapsedMs: 1,
    sourceStart: 10 * (i + 1),
    videoTitle: `Video ${i}`,
    videoId: `id${i}`,
    videoChannel: i === 1 ? undefined : `Channel ${i}`,
  };
};

test("a roundup of three odd parts joins without a re-encode into one 1080x1920 file", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-rt-"));
  const files = syntheticSources(dir);
  const out = path.join(dir, "out");
  const r = await createRoundup(
    {
      title: "Three moments, one header",
      description: "Odd parts.",
      segments: [
        { url: "https://x/v0", start: 0, end: 2.4, source: "A custom label" },
        { url: "https://x/v1", start: 0, end: 3 },
        { url: "https://x/v2", start: 0, end: 2 },
      ],
      captions: false,
    },
    out,
    { cut: fakeCut(files) },
  );
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.warnings ?? [], []); // no fallback re-encode was needed
  const { v, a, duration } = probeAll(r.path!);
  assert.equal(v.width, 1080);
  assert.equal(v.height, 1920);
  assert.equal(v.r_frame_rate, "30/1");
  assert.equal(a.codec_name, "aac");
  assert.equal(a.sample_rate, "48000");
  assert.equal(a.channels, 2);
  const parts = r.segments!;
  const sum = parts.reduce((n, p) => n + p.durationSec, 0);
  assert.ok(Math.abs(duration - sum) <= 0.3, `${duration} vs ${sum}`);
  assert.ok(Math.abs(sum - 7.4) <= 0.3, `parts add up to ${sum}`);
  assert.ok(Math.abs(r.durationSec! - sum) < 0.01);
  assert.deepEqual(parts.map((p) => p.startsAt), [0, parts[0].durationSec, parts[0].durationSec + parts[1].durationSec].map((x) => Math.round(x * 1000) / 1000));
  assert.equal(parts[1].videoChannel, undefined);
  assert.deepEqual(parts.map((p) => p.sourceStart), [10, 20, 30]);
  // credits and preview strip
  const txt = readFileSync(r.descriptionPath!, "utf8");
  assert.ok(txt.startsWith("Odd parts.\n\nSource: \"Video 0\" by Channel 0 https://www.youtube.com/watch?v=id0&t=10s\nSource: \"Video 1\" https://www.youtube.com/watch?v=id1&t=20s\nSource: \"Video 2\" by Channel 2"), txt);
  assert.ok(existsSync(r.previewPath!));
  // nothing left behind next to the result, except the record of which clip has which name
  assert.deepEqual(readdirSync(out).sort(), [".clipsfarm.json", "three-moments-one-header_roundup.jpg", "three-moments-one-header_roundup.mp4", "three-moments-one-header_roundup.txt"]);
});

test("a failed part fails the whole roundup and names it", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-rt-"));
  const files = syntheticSources(dir);
  const out = path.join(dir, "out");
  const r = await createRoundup(
    { title: "T", segments: [0, 1, 2].map((i) => ({ url: `https://x/v${i}`, start: 0, end: 2 })), captions: false },
    out,
    { cut: fakeCut(files, 1) },
  );
  assert.equal(r.ok, false);
  assert.match(r.error!, /Segment 2 \(https:\/\/x\/v1 0-2\) failed: HTTP 429 from the fake/);
  assert.deepEqual(existsSync(out) ? readdirSync(out) : [], []);
});

test("invalid jobs return ok:false without touching anything", async () => {
  const r = await createRoundup(job(1), path.join(os.tmpdir(), "clipsfarm-never-made"));
  assert.equal(r.ok, false);
  assert.match(r.error!, /2 to 12 segments/);
  assert.equal(existsSync(path.join(os.tmpdir(), "clipsfarm-never-made")), false);
});

test("joinParts falls back to a re-encode, with a warning, when the copy join fails or is the wrong length", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-rt-"));
  const enc = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest"];
  const parts = [0, 1].map((i) => makeSource(dir, `p${i}.mp4`, ["-f", "lavfi", "-i", "testsrc2=size=320x568:rate=30:duration=1.5", "-f", "lavfi", "-i", "sine=duration=1.5", ...enc]));
  const { exec } = await import("../src/core.js");
  // 1) the copy join throws
  const dest1 = path.join(dir, "j1.mp4");
  const w1 = await joinParts(parts, [1.5, 1.5], dest1, {
    run: (cmd, args) => (args.includes("copy") ? Promise.reject(new Error("boom")) : exec(cmd, args)),
  });
  assert.match(w1[0], /re-encode because joining without re-encoding failed: boom/);
  assert.ok(Math.abs(probeAll(dest1).duration - 3) < 0.3);
  // 2) the copy join comes out too short
  const dest2 = path.join(dir, "j2.mp4");
  let probes = 0;
  const w2 = await joinParts(parts, [1.5, 1.5], dest2, {
    probe: async () => ({ width: 1, height: 1, hasAudio: true, duration: ++probes === 1 ? 1 : 3 }),
  });
  assert.match(w2[0], /re-encode because the copy-joined video was 1\.00s instead of 3\.00s/);
  assert.ok(existsSync(dest2));
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".part") || f.endsWith(".list.txt")), []);
});

test("joinParts: two joins to the same destination at once each use only their own list and partial file", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-rj-"));
  const dest = path.join(dir, "same_roundup.mp4");
  const seen = new Map<string, string>();
  let waiting = 0;
  let release!: () => void;
  const both = new Promise<void>((r) => (release = r));
  // The fake ffmpeg waits until both joins are running, then reads its own list and writes its output.
  const run = async (_cmd: string, args: string[]) => {
    if (++waiting === 2) release();
    await both;
    const list = await readFile(args[args.indexOf("-i") + 1], "utf8");
    const out = args[args.length - 1];
    seen.set(out, list);
    writeFileSync(out, list);
    return { stdout: "", stderr: "" };
  };
  const probe = async () => ({ width: 1, height: 1, hasAudio: true, duration: 2 });
  await Promise.all([
    joinParts(["/a/one.mp4", "/a/two.mp4"], [1, 1], dest, { run, probe }),
    joinParts(["/b/three.mp4", "/b/four.mp4"], [1, 1], dest, { run, probe }),
  ]);
  const lists = [...seen.values()].sort();
  assert.equal(seen.size, 2, "each join wrote to its own partial file");
  assert.match(lists[0], /\/a\/one\.mp4[\s\S]*\/a\/two\.mp4/);
  assert.doesNotMatch(lists[0], /\/b\//);
  assert.match(lists[1], /\/b\/three\.mp4[\s\S]*\/b\/four\.mp4/);
  assert.doesNotMatch(lists[1], /\/a\//);
  assert.deepEqual(readdirSync(dir), ["same_roundup.mp4"], "no scratch files left behind");
});
