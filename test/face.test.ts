import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { clusterDetections, decodeArgs, detectFaces, loadFaceCascade, parseCutTimes, unpackCascade } from "../src/face.js";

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
