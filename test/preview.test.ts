import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { makePreview, nextPreviews, previewPathFor } from "../src/preview.js";
import { createClip } from "../src/core.js";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Width and height from a JPEG's SOF marker. */
function jpegSize(file: string): { width: number; height: number } {
  const b = readFileSync(file);
  assert.equal(b[0], 0xff);
  assert.equal(b[1], 0xd8);
  let i = 2;
  while (i < b.length) {
    assert.equal(b[i], 0xff);
    const marker = b[i + 1];
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  throw new Error("no SOF marker");
}

test("makePreview tiles 4 frames, 480 px tall, into one small JPEG", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-preview-"));
  for (const [size, tileW] of [["1280x720", 854], ["1080x1920", 270]] as const) {
    const src = path.join(dir, `src-${size}.mp4`);
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=30:duration=3`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", src,
    ]);
    const jpg = await makePreview(src, 3);
    assert.equal(jpg, previewPathFor(src));
    assert.ok(jpg.endsWith(".jpg"));
    const bytes = statSync(jpg).size;
    assert.ok(bytes > 2000, `non-trivial size, got ${bytes}`);
    assert.ok(bytes < 400_000, `reasonably small, got ${bytes}`);
    assert.deepEqual(jpegSize(jpg), { width: tileW * 4, height: 480 });
    // Works without a known duration too.
    assert.equal(await makePreview(src), jpg);
  }
});

test("makePreview rejects for a missing clip (callers turn it into a warning)", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  await assert.rejects(makePreview("/nonexistent/clip.mp4", 3));
});

test("a failed preview never fails a clip", async () => {
  const r = await createClip({ url: "https://youtu.be/x", start: 10, end: 2 }, os.tmpdir());
  assert.equal(r.ok, false); // still a per-job error, and no preview attempted
  assert.equal(r.previewPath, undefined);
});

test("nextPreviews sends each preview once and at most 6 per response", () => {
  const clips = Array.from({ length: 8 }, (_, i) => ({ id: i, previewPath: `/o/${i}.jpg` }));
  const sent = new Set<string>();
  const first = nextPreviews(clips, sent);
  assert.deepEqual(first.send.map((c) => c.id), [0, 1, 2, 3, 4, 5]);
  assert.equal(first.remaining, 2);
  for (const c of first.send) sent.add(c.previewPath);

  // A later response only carries the ones not yet sent.
  const second = nextPreviews(clips, sent);
  assert.deepEqual(second.send.map((c) => c.id), [6, 7]);
  assert.equal(second.remaining, 0);
  for (const c of second.send) sent.add(c.previewPath);
  assert.deepEqual(nextPreviews(clips, sent), { send: [], remaining: 0 });

  // Clips without a preview are skipped.
  assert.deepEqual(nextPreviews([{ id: 9 }], new Set()), { send: [], remaining: 0 });
});
