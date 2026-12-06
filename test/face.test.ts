import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  clusterDetections, decodeArgs, decodeFramesArgs, detectFaces, detectSmallFaces, loadFaceCascade, parseCutTimes, rangeIndices, SMALL_DETECT,
  SMALL_DETECT_WIDTH, unpackCascade,
} from "../src/face.js";

const fixture = new Uint8Array(readFileSync(fileURLToPath(new URL("./fixtures/face-640x360.gray", import.meta.url))));

test("the detector finds the three astronauts in a real frame", () => {
  const found = detectFaces({ pixels: fixture, width: 640, height: 360 }, loadFaceCascade()).sort((a, b) => a.x - b.x);
  assert.equal(found.length, 3);
  // Left, middle and right face, at about x = 208, 305 and 394.
  for (const [face, x] of [[found[0], 208], [found[1], 305], [found[2], 394]] as const) {
    assert.ok(Math.abs(face.x - x) < 20, `face at ${face.x}, expected near ${x}`);
    assert.ok(face.y > 80 && face.y < 130, `face row ${face.y}`);
    assert.ok(face.size > 35 && face.size < 60, `face size ${face.size}`);
  }
});

test("the detector finds nothing in a blank frame", () => {
  const blank = { pixels: new Uint8Array(640 * 360).fill(128), width: 640, height: 360 };
  assert.deepEqual(detectFaces(blank, loadFaceCascade()), []);
});

test("unpackCascade rejects a file that is not a cascade", () => {
  assert.throws(() => unpackCascade(new Uint8Array(64)), /Not a pico cascade/);
});

test("clusterDetections merges overlapping hits and keeps apart hits", () => {
  const clusters = clusterDetections(
    [[100, 100, 40, 3], [102, 101, 42, 2], [99, 99, 40, 1], [100, 300, 40, 4]],
    0.2,
  );
  assert.equal(clusters.length, 2);
  const near = clusters.find((c) => c[1] < 200)!;
  assert.equal(near[3], 6); // scores add up
  assert.ok(Math.abs(near[1] - 100) < 2);
});

test("parseCutTimes reads showinfo pts_time values and skips time 0", () => {
  const log = [
    "[Parsed_showinfo_5 @ 0x1] n:   0 pts:      0 pts_time:0       duration:  1 fmt:yuv420p",
    "[Parsed_showinfo_5 @ 0x1] n: 120 pts:  90000 pts_time:3.5     duration:  1 fmt:yuv420p",
    "frame= 10 something",
  ].join("\n");
  assert.deepEqual(parseCutTimes(log), [3.5]);
});

test("decodeArgs builds one binary-safe pass with scene detection, without a shell", () => {
  const args = decodeArgs("in.mp4", 1.5, 1280, 720);
  assert.deepEqual(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 2), ["-ss", "1.500"]);
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.match(graph, /fps=5,scale=640:360,format=gray/);
  assert.match(graph, /select='gt\(scene,0\.35\)\+eq\(n,0\)'/);
  assert.ok(args.includes("rawvideo") && args.includes("pipe:1"));
});

/** The fixture shrunk by `scale` (bilinear) and pasted onto a grey 960x540 frame: its faces shrink, the frame does not. */
function shrunkOnCanvas(scale: number) {
  const [w, h] = [640, 360];
  const [nw, nh] = [Math.round(w * scale), Math.round(h * scale)];
  const canvas = new Uint8Array(SMALL_DETECT_WIDTH * 540).fill(120);
  for (let y = 0; y < nh; y++)
    for (let x = 0; x < nw; x++) {
      const sx = (x + 0.5) * (w / nw) - 0.5;
      const sy = (y + 0.5) * (h / nh) - 0.5;
      const [x0, y0] = [Math.max(0, Math.floor(sx)), Math.max(0, Math.floor(sy))];
      const [x1, y1] = [Math.min(w - 1, x0 + 1), Math.min(h - 1, y0 + 1)];
      const [fx, fy] = [sx - x0, sy - y0];
      canvas[(100 + y) * SMALL_DETECT_WIDTH + 150 + x] = Math.round(
        fixture[y0 * w + x0] * (1 - fx) * (1 - fy) + fixture[y0 * w + x1] * fx * (1 - fy) + fixture[y1 * w + x0] * (1 - fx) * fy + fixture[y1 * w + x1] * fx * fy,
      );
    }
  return { pixels: canvas, width: SMALL_DETECT_WIDTH, height: 540 };
}

test("the small-face detector finds faces of about 4% of the frame width that the normal pass misses", () => {
  const img = shrunkOnCanvas(0.8); // faces of 37-38 px in a 960 px frame
  const normal = detectFaces(img, loadFaceCascade(), { minSize: 40 }); // what the first pass would do at this width
  const small = detectSmallFaces(img, loadFaceCascade()).sort((a, b) => a.x - b.x);
  // The two smaller astronauts (originally at x = 208 and 305) are found at 80% of those positions.
  assert.equal(normal.filter((f) => f.x < 300).length, 0, "the normal pass sees neither");
  assert.ok(small.length >= 2, `found ${small.length}`);
  for (const [i, x] of [[0, 150 + 166], [1, 150 + 244]] as const) {
    assert.ok(Math.abs(small[i].x - x) < 15, `face at ${small[i].x}, expected near ${x}`);
    assert.ok(small[i].size >= 34 && small[i].size < 46, `size ${small[i].size}`);
    assert.ok(small[i].size / SMALL_DETECT_WIDTH >= 0.035 && small[i].size / SMALL_DETECT_WIDTH < 0.05);
  }
  assert.ok(small.every((f) => f.score >= 4));
});

test("the small-face detector stays quiet on a blank frame and ignores big faces", () => {
  const blank = { pixels: new Uint8Array(960 * 540).fill(128), width: 960, height: 540 };
  assert.deepEqual(detectSmallFaces(blank, loadFaceCascade()), []);
  assert.equal(SMALL_DETECT.minSize, 34); // 3.5% of 960
  assert.ok(SMALL_DETECT.maxSize! <= 90);
});

test("decodeFramesArgs picks frames by number on the 5 fps grid and renumbers them", () => {
  const args = decodeFramesArgs("in.mp4", 0, 1920, 1080, [{ from: 0, to: 25, stride: 2 }, { from: 80, to: 99, stride: 4 }], 960);
  const vf = args[args.indexOf("-vf") + 1];
  assert.match(vf, /^fps=5,select='gte\(n,0\)\*lt\(n,25\)\*not\(mod\(n-0,2\)\)\+gte\(n,80\)\*lt\(n,99\)\*not\(mod\(n-80,4\)\)',setpts=N\/\(5\*TB\),scale=960:540,format=gray$/);
  assert.ok(!args.includes("-ss"));
  assert.deepEqual(decodeFramesArgs("in.mp4", 1.5, 1280, 720, [{ from: 2, to: 4, stride: 2 }], 960).slice(4, 6), ["-ss", "1.500"]);
  assert.deepEqual(rangeIndices([{ from: 0, to: 7, stride: 2 }, { from: 10, to: 12, stride: 4 }]), [0, 2, 4, 6, 10]);
});
