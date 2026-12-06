/**
 * Face detection with no native or heavy dependencies, for the "stack" layout.
 *
 * This is a TypeScript port of the pico face detector by Nenad Markus
 * (https://github.com/nenadmarkus/pico, reference JavaScript implementation:
 * https://github.com/nenadmarkus/picojs, `pico.js`: `unpack_cascade`,
 * `run_cascade`, `cluster_detections`). The trained cascade `facefinder` is
 * shipped in `assets/pico/` together with its MIT licence.
 *
 * pico slides a window over a grayscale image and asks a cascade of small
 * decision trees whether the window holds a face. It finds frontal and
 * slightly turned faces, and misses profiles and faces smaller than the
 * minimum size. That is good enough to aim a close-up.
 *
 * `decodeGrayFrames` feeds it from one ffmpeg process that decodes the clip to
 * raw grayscale frames at a few frames per second and, in the same pass, lists
 * the hard cuts (scene changes).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveTool } from "./tools.js";

// ---------- pico port ----------

export interface GrayImage {
  /** Row-major 8-bit pixels, `width * height` of them. */
  pixels: Uint8Array;
  width: number;
  height: number;
}

/** A detected face: `x`, `y` is the centre and `size` the side of the square box, all in pixels. */
export interface FaceBox {
  x: number;
  y: number;
  size: number;
  score: number;
}

/** Scores one window: row and column of its centre, its size, the image pixels and the image width. */
export type Classifier = (r: number, c: number, s: number, pixels: Uint8Array, ldim: number) => number;

/** Builds the window classifier from the bytes of a pico cascade file. */
export function unpackCascade(bytes: Uint8Array): Classifier {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The first 8 bytes are a version number and training data we don't need.
  let p = 8;
  const tdepth = view.getInt32(p, true);
  p += 4;
  const ntrees = view.getInt32(p, true);
  p += 4;
  if (!(tdepth > 0 && tdepth < 16 && ntrees > 0)) throw new Error("Not a pico cascade file.");

  const leaves = 2 ** tdepth;
  const tcodes = new Int8Array(ntrees * 4 * leaves);
  const tpreds = new Float32Array(ntrees * leaves);
  const thresh = new Float32Array(ntrees);
  for (let t = 0; t < ntrees; t++) {
    // Binary tests of the internal nodes (the first node slot is unused).
    for (let i = 0; i < 4 * leaves - 4; i++) tcodes[t * 4 * leaves + 4 + i] = view.getInt8(p + i);
    p += 4 * leaves - 4;
    for (let i = 0; i < leaves; i++, p += 4) tpreds[t * leaves + i] = view.getFloat32(p, true);
    thresh[t] = view.getFloat32(p, true);
    p += 4;
  }

  return (r, c, s, pixels, ldim) => {
    r *= 256;
    c *= 256;
    let root = 0;
    let o = 0;
    for (let i = 0; i < ntrees; i++) {
      let idx = 1;
      for (let j = 0; j < tdepth; j++) {
        // `>> 8` is an integer division; comparing two pixels is one binary test.
        idx =
          2 * idx +
          (pixels[((r + tcodes[root + 4 * idx] * s) >> 8) * ldim + ((c + tcodes[root + 4 * idx + 1] * s) >> 8)] <=
          pixels[((r + tcodes[root + 4 * idx + 2] * s) >> 8) * ldim + ((c + tcodes[root + 4 * idx + 3] * s) >> 8)]
            ? 1
            : 0);
      }
      o += tpreds[leaves * i + idx - leaves];
      if (o <= thresh[i]) return -1;
      root += 4 * leaves;
    }
    return o - thresh[ntrees - 1];
  };
}

export interface DetectParams {
  /** Window step as a fraction of the window size. Default 0.1. */
  shiftFactor: number;
  /** Window size growth per scale. Default 1.1. */
  scaleFactor: number;
  /** Smallest face side in pixels. Default 40 (at 640 wide). */
  minSize: number;
  /** Largest face side in pixels. Default: the image height. */
  maxSize?: number;
  /** Overlap (intersection over union) above which two detections are the same face. Default 0.2. */
  iou: number;
  /** Clustered score a face must reach to be kept. Default 5. */
  minScore: number;
}

export const DEFAULT_DETECT: DetectParams = { shiftFactor: 0.1, scaleFactor: 1.1, minSize: 40, iou: 0.2, minScore: 5 };

/** Scans the image at all positions and scales. Returns raw `[row, col, size, score]` hits. */
export function runCascade(img: GrayImage, classify: Classifier, p: Pick<DetectParams, "shiftFactor" | "scaleFactor" | "minSize"> & { maxSize: number }): number[][] {
  const hits: number[][] = [];
  for (let scale = p.minSize; scale <= p.maxSize; scale *= p.scaleFactor) {
    const step = Math.max(p.shiftFactor * scale, 1) >> 0;
    const offset = (scale / 2 + 1) >> 0;
    for (let r = offset; r <= img.height - offset; r += step)
      for (let c = offset; c <= img.width - offset; c += step) {
        const q = classify(r, c, scale, img.pixels, img.width);
        if (q > 0) hits.push([r, c, scale, q]);
      }
  }
  return hits;
}

/** Merges overlapping hits (non-maximum suppression). A cluster's score is the sum of its members' scores. */
export function clusterDetections(hits: number[][], iouThreshold: number): number[][] {
  const dets = [...hits].sort((a, b) => b[3] - a[3]);
  const iou = (a: number[], b: number[]) => {
    const overR = Math.max(0, Math.min(a[0] + a[2] / 2, b[0] + b[2] / 2) - Math.max(a[0] - a[2] / 2, b[0] - b[2] / 2));
    const overC = Math.max(0, Math.min(a[1] + a[2] / 2, b[1] + b[2] / 2) - Math.max(a[1] - a[2] / 2, b[1] - b[2] / 2));
    return (overR * overC) / (a[2] * a[2] + b[2] * b[2] - overR * overC);
  };
  const taken = new Array<boolean>(dets.length).fill(false);
  const clusters: number[][] = [];
  for (let i = 0; i < dets.length; i++) {
    if (taken[i]) continue;
    let r = 0, c = 0, s = 0, q = 0, n = 0;
    for (let j = i; j < dets.length; j++)
      if (iou(dets[i], dets[j]) > iouThreshold) {
        taken[j] = true;
        r += dets[j][0];
        c += dets[j][1];
        s += dets[j][2];
        q += dets[j][3];
        n++;
      }
    clusters.push([r / n, c / n, s / n, q]);
  }
  return clusters;
}

/** Finds the faces in one grayscale image, strongest first. */
export function detectFaces(img: GrayImage, classify: Classifier, params: Partial<DetectParams> = {}): FaceBox[] {
  const p = { ...DEFAULT_DETECT, ...params };
  const hits = runCascade(img, classify, { ...p, maxSize: p.maxSize ?? img.height });
  return clusterDetections(hits, p.iou)
    .filter((d) => d[3] >= p.minScore)
    .map((d) => ({ x: d[1], y: d[0], size: d[2], score: d[3] }));
}

/**
 * Second pass for faces too small for the normal detector (under 6% of the frame
 * width at 640 wide, e.g. two people at a table in a wide shot): a 960 wide
 * frame, faces from 34 px (3.5% of the width) up to 9%, a finer window step
 * (small faces need it: at the normal 0.1 a 5% face is missed in most frames)
 * and a lower score. Slow (about 0.13 s per frame on a 2023 laptop), so
 * `analyzeClip` runs it only on shots where the normal pass found no face.
 */
export const SMALL_DETECT_WIDTH = 960;
export const SMALL_DETECT: Partial<DetectParams> = { minSize: 34, maxSize: Math.round(SMALL_DETECT_WIDTH * 0.09), shiftFactor: 0.07, minScore: 4 };

/** Finds faces between 3.5% and 9% of the frame width in a 960 wide grayscale image, strongest first. */
export function detectSmallFaces(img: GrayImage, classify: Classifier): FaceBox[] {
  return detectFaces(img, classify, SMALL_DETECT);
}

let cascade: Classifier | undefined;

/** The face cascade shipped with the package (`assets/pico/facefinder`), loaded once. */
export function loadFaceCascade(): Classifier {
  cascade ??= unpackCascade(readFileSync(fileURLToPath(new URL("../assets/pico/facefinder", import.meta.url))));
  return cascade;
}

// ---------- decoding frames with ffmpeg ----------

/** Width the frames are scaled to for detection. */
export const DETECT_WIDTH = 640;
/** Frames per second sampled for detection. */
export const DETECT_FPS = 5;
/** ffmpeg scene score above which two frames count as a hard cut. */
export const CUT_SCORE = 0.35;

/** Height of the detection frames for a source of this shape (even, like ffmpeg's `scale=w:-2`). */
export function detectHeight(srcW: number, srcH: number, width = DETECT_WIDTH): number {
  return Math.max(2, Math.round((width * srcH) / srcW / 2) * 2);
}

/** ffmpeg arguments: gray frames to stdout, scene-cut times (showinfo) to stderr, both from one decode. */
export function decodeArgs(src: string, trim: number, srcW: number, srcH: number): string[] {
  const h = detectHeight(srcW, srcH);
  return [
    "-hide_banner", "-nostats", "-loglevel", "info",
    ...(trim > 0.01 ? ["-ss", trim.toFixed(3)] : []),
    "-i", src,
    "-filter_complex",
    `[0:v]split=2[a][b];[a]fps=${DETECT_FPS},scale=${DETECT_WIDTH}:${h},format=gray[g];` +
      `[b]scale=320:-2,select='gt(scene,${CUT_SCORE})+eq(n,0)',showinfo[s]`,
    "-map", "[g]", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
    "-map", "[s]", "-f", "null", "-",
  ];
}

/** Scene-cut times (seconds) from ffmpeg's showinfo output. The first frame is always listed (ffmpeg fails on an output that gets no frames), so cuts at 0 are not cuts. */
export function parseCutTimes(stderr: string): number[] {
  return [...stderr.matchAll(/pts_time:\s*([0-9.]+)/g)].map((m) => Number(m[1])).filter((t) => Number.isFinite(t) && t > 0);
}

/**
 * Runs ffmpeg and hands each fixed-size raw frame to `onFrame` as it arrives,
 * so a long clip is never held in memory. Binary-safe (unlike `exec`, which
 * decodes stdout as text); no shell. Returns ffmpeg's stderr.
 */
async function streamGrayFrames(
  args: string[],
  width: number,
  height: number,
  onFrame: (frame: GrayImage, index: number) => void,
): Promise<string> {
  const frameBytes = width * height;
  // The same ffmpeg the rest of clipsfarm runs: the system copy, or its own when none is installed.
  const p = spawn(await resolveTool("ffmpeg"), args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  p.stderr.on("data", (d) => {
    // Keep the tail only: showinfo lines are small but a bad file can be chatty.
    stderr = (stderr + d).slice(-200_000);
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    p.on("error", (e) => reject(new Error(`Failed to run ffmpeg: ${e.message}. Is it installed and on PATH?`)));
    p.on("close", resolve);
  });
  closed.catch(() => {});

  let pending: Buffer = Buffer.alloc(0);
  let index = 0;
  try {
    // Async iteration applies backpressure: ffmpeg waits while we detect.
    for await (const chunk of p.stdout) {
      pending = pending.length ? Buffer.concat([pending, chunk as Buffer]) : (chunk as Buffer);
      while (pending.length >= frameBytes) {
        // Copy: the next chunk may reuse the memory behind a slice.
        const pixels = new Uint8Array(pending.subarray(0, frameBytes));
        pending = pending.subarray(frameBytes);
        onFrame({ pixels, width, height }, index++);
      }
    }
  } catch (e) {
    p.kill();
    throw e;
  }
  const code = await closed;
  if (code !== 0) throw new Error(`ffmpeg exited ${code}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`);
  return stderr;
}

/** Decodes the clip at 5 fps into 640 wide gray frames, one `onFrame` call each, and returns the hard cuts found on the way. */
export async function decodeGrayFrames(
  src: string,
  trim: number,
  srcW: number,
  srcH: number,
  onFrame: (frame: GrayImage, index: number) => void,
): Promise<{ cuts: number[]; width: number; height: number }> {
  const width = DETECT_WIDTH;
  const height = detectHeight(srcW, srcH);
  const stderr = await streamGrayFrames(decodeArgs(src, trim, srcW, srcH), width, height, onFrame);
  return { cuts: parseCutTimes(stderr), width, height };
}

/**
 * ffmpeg arguments for the second pass: only the given frames of the 5 fps
 * sequence `decodeArgs` produces (frame n is at n / 5 seconds), as gray frames
 * `width` wide. Frames come out in ascending index order, so the k-th frame
 * read is `indices[k]`. `ranges` are [from, to) frame index runs taking every
 * `stride`-th frame.
 */
export function decodeFramesArgs(src: string, trim: number, srcW: number, srcH: number, ranges: FrameRange[], width: number): string[] {
  const h = detectHeight(srcW, srcH, width);
  const pick = ranges.map((r) => `gte(n,${r.from})*lt(n,${r.to})*not(mod(n-${r.from},${r.stride}))`).join("+");
  return [
    "-hide_banner", "-nostats", "-loglevel", "error",
    ...(trim > 0.01 ? ["-ss", trim.toFixed(3)] : []),
    "-i", src,
    // setpts renumbers the picked frames at 5 fps, so ffmpeg neither repeats nor drops any to fill the gaps.
    "-vf", `fps=${DETECT_FPS},select='${pick}',setpts=N/(${DETECT_FPS}*TB),scale=${width}:${h},format=gray`,
    "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
  ];
}

/** A run of frame numbers [from, to) of which every `stride`-th (counting from `from`) is wanted. */
export interface FrameRange {
  from: number;
  to: number;
  stride: number;
}

/** The frame numbers a list of ranges stands for, in ascending order. */
export function rangeIndices(ranges: FrameRange[]): number[] {
  const out: number[] = [];
  for (const r of ranges) for (let n = r.from; n < r.to; n += r.stride) out.push(n);
  return out;
}

/** Decodes just the frames in `ranges` (see `decodeFramesArgs`); `onFrame` gets each one with its frame number. */
export async function decodeSelectedFrames(
  src: string,
  trim: number,
  srcW: number,
  srcH: number,
  ranges: FrameRange[],
  width: number,
  onFrame: (frame: GrayImage, frameNumber: number) => void,
): Promise<void> {
  const wanted = rangeIndices(ranges);
  if (!wanted.length) return;
  const height = detectHeight(srcW, srcH, width);
  await streamGrayFrames(decodeFramesArgs(src, trim, srcW, srcH, ranges, width), width, height, (img, k) => {
    if (k < wanted.length) onFrame(img, wanted[k]);
  });
}
