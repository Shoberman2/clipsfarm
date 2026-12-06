import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderViral } from "../src/viral.js";
import { cropFilter } from "../src/stack.js";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const skip = !hasFfmpeg && "ffmpeg not installed";

function makeSource(dir: string, size: string, name = "src.mp4") {
  const src = path.join(dir, name);
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=30:duration=3`,
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", src,
  ]);
  return src;
}

function probe(file: string) {
  const { streams, format } = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", file]).toString(),
  );
  const v = streams.find((s: { codec_type: string }) => s.codec_type === "video");
  return { width: v.width, height: v.height, audio: streams.some((s: { codec_type: string }) => s.codec_type === "audio"), duration: Number(format.duration) };
}

const words = "this is a stacked clip test".split(" ").map((text, i) => ({ start: 0.2 + i * 0.4, end: 0.55 + i * 0.4, text }));

test("stack layout with a manual focus renders 1080x1920 with audio, and so does fit", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-stack-"));
  const src = makeSource(dir, "1280x720");
  for (const layout of ["stack", "fit"] as const) {
    for (const background of ["#000000", "blur"]) {
      const out = path.join(dir, `out-${layout}-${background.replace("#", "")}.mp4`);
      const r = await renderViral(src, out, words, { title: "A hook header that wraps onto two lines", layout, focus: "center", background });
      assert.equal(r.layout, layout);
      assert.deepEqual(r.warnings, []);
      const p = probe(out);
      assert.deepEqual([p.width, p.height], [1080, 1920]);
      assert.ok(p.audio);
      assert.ok(Math.abs(p.duration - 3) < 0.2, `duration ${p.duration}`);
    }
  }
});

test("stack layout without a face and without focus falls back to fit with a warning", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-stack-"));
  const src = makeSource(dir, "1280x720");
  const out = path.join(dir, "out.mp4");
  const r = await renderViral(src, out, undefined, { layout: "stack" });
  assert.equal(r.layout, "fit");
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /no face found/);
  assert.deepEqual([probe(out).width, probe(out).height], [1080, 1920]);
});

test("stack layout on a vertical video falls back to fit with a warning", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-stack-"));
  const src = makeSource(dir, "720x1280");
  const out = path.join(dir, "out.mp4");
  const r = await renderViral(src, out, undefined, { layout: "stack", focus: "left" });
  assert.equal(r.layout, "fit");
  assert.match(r.warnings[0], /widescreen/);
  assert.deepEqual([probe(out).width, probe(out).height], [1080, 1920]);
});

test("an explicit {x, y} focus renders too", { skip }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-stack-"));
  const src = makeSource(dir, "1280x720");
  const out = path.join(dir, "out.mp4");
  const r = await renderViral(src, out, words, { title: "Hook", layout: "stack", focus: { x: 0.2, y: 0.5 } });
  assert.equal(r.layout, "stack");
  assert.deepEqual([probe(out).width, probe(out).height], [1080, 1920]);
});

test("a multi-interval crop filter is accepted by ffmpeg and moves the crop at the boundaries", { skip }, () => {
  // SMPTE bars are static: the pixel under a 2x2 crop only changes if the crop position changes.
  const filter = cropFilter({
    w: 2,
    h: 2,
    intervals: [
      { from: 0, to: 1, x: 10, y: 10 }, // first bar
      { from: 1, to: 2, x: 300, y: 10 }, // last bar
      { from: 2, to: 3, x: 10, y: 10 },
    ],
  });
  const raw = execFileSync(
    "ffmpeg",
    ["-loglevel", "error", "-f", "lavfi", "-i", "smptebars=size=320x240:rate=10:duration=3", "-vf", `${filter},format=gray`, "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"],
    { maxBuffer: 1 << 20 },
  );
  const frames = raw.length / 4;
  assert.equal(frames, 30);
  const at = (t: number) => raw[Math.floor(t * 10) * 4];
  assert.equal(at(0.5), at(2.5));
  assert.notEqual(at(0.5), at(1.5));
});
