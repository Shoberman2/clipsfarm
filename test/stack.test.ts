import { test } from "node:test";
import assert from "node:assert/strict";
import { computeStackLayout } from "../src/viral.js";
import {
  boxMotion,
  buildTracks,
  cropExpression,
  cropFilter,
  cropOrigin,
  cropOriginAt,
  cropSize,
  facelessRanges,
  focusPlan,
  panKeyframes,
  parseFocus,
  planCrop,
  shotBounds,
  simplifyIntervals,
  type CropInterval,
  type FaceDet,
} from "../src/stack.js";

// ---------- layout ----------

test("computeStackLayout: header, full frame, gap, close-up and caption fit the canvas", () => {
  for (const headerH of [0, 200, 281]) {
    const l = computeStackLayout(1280, 720, headerH, 360)!;
    assert.ok(l, "widescreen is accepted");
    assert.equal(l.fgW, 1080);
    assert.equal(l.fgH, 608);
    assert.equal(l.closeW, 1080);
    // Nothing overlaps: header, then frame, then a 6 px gap, then the close-up.
    assert.ok(l.headerY >= 100);
    if (headerH) assert.ok(l.headerY + headerH <= l.videoTop, "header sits above the frame");
    else assert.equal(l.videoTop, 100);
    assert.equal(l.closeTop, l.videoTop + l.fgH + 6);
    // Inside the canvas, with a bottom margin of about 60 px.
    assert.ok(l.closeTop + l.closeH <= 1920 - 60);
    assert.ok(l.closeTop + l.closeH > 1920 - 64);
    // All sizes and positions are even.
    for (const n of [l.fgW, l.fgH, l.videoTop, l.closeTop, l.closeH, l.closeW]) assert.equal(n % 2, 0);
    // The caption strip is centred on the seam and stays on the canvas, clear of the header.
    const seam = l.videoTop + l.fgH + 3;
    assert.ok(Math.abs(l.captionY + 180 - seam) <= 1);
    assert.ok(l.captionY >= l.videoTop && l.captionY + 360 <= l.closeTop + l.closeH);
  }
  // No header: the close-up gets taller.
  assert.ok(computeStackLayout(1280, 720, 0, 360)!.closeH > computeStackLayout(1280, 720, 250, 360)!.closeH);
});

test("computeStackLayout: vertical, square and slightly tall videos use the normal layout", () => {
  assert.equal(computeStackLayout(1080, 1920, 200, 360), undefined);
  assert.equal(computeStackLayout(1000, 1000, 0, 360), undefined);
  assert.equal(computeStackLayout(1000, 800, 0, 360), undefined); // 5:4
  assert.ok(computeStackLayout(1600, 1200, 0, 360)); // 4:3
});

test("computeStackLayout: a huge header leaves no room for a useful close-up", () => {
  assert.equal(computeStackLayout(1600, 1200, 700, 360), undefined);
});

// ---------- planning ----------

const SRC_W = 1280;
const SRC_H = 720;
const ASPECT = 1080 / 920;

/** Detections for one steady face, sampled at 5 fps from `from` to `to`. */
function face(x: number, y: number, from: number, to: number, opts: { size?: number; motion?: (t: number) => number } = {}): FaceDet[] {
  const out: FaceDet[] = [];
  for (let t = from; t < to - 1e-9; t += 0.2) {
    const tt = Math.round(t * 10) / 10;
    out.push({ t: tt, x, y, size: opts.size ?? 90, score: 30, motion: opts.motion ? opts.motion(tt) : 1 });
  }
  return out;
}

const plan = (dets: FaceDet[], cuts: number[] = [], duration = 10) =>
  planCrop({ dets, cuts, duration, srcW: SRC_W, srcH: SRC_H, panelAspect: ASPECT })!;

test("planCrop: one static face gives one interval centred on it, face above the middle", () => {
  const p = plan(face(640, 300, 0, 10, { size: 90 }));
  assert.equal(p.intervals.length, 1);
  assert.deepEqual([p.intervals[0].from, p.intervals[0].to], [0, 10]);
  // Face fills 40% of the crop height: 90 / 0.4 = 225, clamped up to 40% of the source (288).
  assert.equal(p.h, 288);
  assert.equal(p.w, Math.floor((288 * ASPECT) / 2) * 2);
  assert.ok(Math.abs(p.intervals[0].x + p.w / 2 - 640) <= 2);
  const faceInCrop = (300 - p.intervals[0].y) / p.h;
  assert.ok(faceInCrop > 0.35 && faceInCrop < 0.5, `face at ${faceInCrop} of the panel`);
});

test("planCrop: the crop is larger for a big face and never exceeds the frame", () => {
  const big = plan(face(640, 300, 0, 10, { size: 200 }));
  assert.equal(big.h, 500); // 200 / 0.4
  const huge = plan(face(640, 300, 0, 10, { size: 600 }));
  assert.equal(huge.h, 720); // clamped to the source height
  assert.ok(huge.w <= SRC_W);
});

test("planCrop: a hard cut re-aims the close-up (face moves from left to right)", () => {
  const dets = [...face(300, 300, 0, 4), ...face(980, 280, 4, 10)];
  const p = plan(dets, [4]);
  assert.equal(p.intervals.length, 2);
  assert.equal(p.intervals[0].to, 4);
  assert.ok(p.intervals[0].x + p.w / 2 < 400);
  assert.ok(p.intervals[1].x + p.w / 2 > 900);
});

test("planCrop: with two static faces the close-up follows the one whose mouth moves, holding 2 s", () => {
  const left = (t: number) => (t < 4 || t >= 8 ? 6 : 1);
  const right = (t: number) => (t >= 4 && t < 8 ? 6 : 1);
  const dets = [...face(350, 300, 0, 12, { motion: left }), ...face(900, 300, 0, 12, { motion: right })];
  const p = plan(dets, [], 12);
  const centres = p.intervals.map((iv) => iv.x + p.w / 2);
  assert.equal(p.intervals.length, 3, JSON.stringify(p.intervals));
  assert.ok(centres[0] < 500 && centres[1] > 800 && centres[2] < 500);
  // Each turn lasts at least the 2 s hold.
  for (const iv of p.intervals) assert.ok(iv.to - iv.from >= 2 - 1e-6);
  // The switch happens near the real change (4 s and 8 s), not long after it.
  assert.ok(Math.abs(p.intervals[0].to - 4) <= 1.2);
  assert.ok(Math.abs(p.intervals[1].to - 8) <= 1.2);
});

test("planCrop: quick back-and-forth between speakers does not flicker", () => {
  // Mouths alternate every 0.6 s, faster than the 2 s hold.
  const a = (t: number) => (Math.floor(t / 0.6) % 2 === 0 ? 6 : 1);
  const b = (t: number) => (Math.floor(t / 0.6) % 2 === 0 ? 1 : 6);
  const p = plan([...face(350, 300, 0, 10, { motion: a }), ...face(900, 300, 0, 10, { motion: b })]);
  for (const iv of p.intervals) assert.ok(iv.to - iv.from >= 2 - 1e-6);
});

test("planCrop: when mouth motion is inconclusive the close-up stays on the heaviest face", () => {
  const dets = [...face(350, 300, 0, 10, { size: 100, motion: () => 3 }), ...face(900, 300, 0, 10, { size: 90, motion: () => 3.2 })];
  const p = plan(dets);
  assert.equal(p.intervals.length, 1);
  assert.ok(p.intervals[0].x + p.w / 2 < 500);
});

test("planCrop: a faceless shot of 1 s or more centres the close-up; a first faceless shot centres too", () => {
  // Shots: 0-4 no face, 4-8 a face on the right, 8-10 no face again (2 s), 10-14 a face on the left.
  const dets = [...face(980, 300, 4, 8), ...face(300, 300, 10, 14)];
  const p = plan(dets, [4, 8, 10], 14);
  const centres = p.intervals.map((iv) => iv.x + p.w / 2);
  assert.equal(p.intervals.length, 4, JSON.stringify(p.intervals));
  assert.ok(Math.abs(centres[0] - SRC_W / 2) <= 2, "first shot: centre");
  assert.ok(centres[1] > 900, "face on the right");
  assert.ok(Math.abs(centres[2] - SRC_W / 2) <= 2, "a 2 s shot with no face: centre, not the right-hand face of the shot before");
  assert.ok(centres[3] < 400);
  // The centre is vertical too: the crop is as far from the top as from the bottom.
  assert.ok(Math.abs(p.intervals[2].y * 2 + p.h - SRC_H) <= 2);
});

test("planCrop: a faceless flash cut under 1 s keeps the previous position", () => {
  const dets = [...face(980, 300, 0, 4), ...face(300, 300, 4.6, 8)];
  const p = plan(dets, [4, 4.6], 8);
  // 0-4 right face, 4-4.6 (0.6 s) no face, 4.6-8 left face.
  assert.equal(p.intervals.length, 2, JSON.stringify(p.intervals));
  assert.ok(p.intervals[0].x + p.w / 2 > 900);
  assert.equal(p.intervals[0].to, 4.6, "the flash joined the shot before it");
  assert.ok(p.intervals[1].x + p.w / 2 < 400);
  // Exactly 1 s counts as a real shot.
  const q = plan([...face(980, 300, 0, 4), ...face(300, 300, 5, 8)], [4, 5], 8);
  assert.equal(q.intervals.length, 3);
  assert.ok(Math.abs(q.intervals[1].x + q.w / 2 - SRC_W / 2) <= 2);
});

test("planCrop: no faces anywhere gives no plan", () => {
  assert.equal(planCrop({ dets: [], cuts: [], duration: 5, srcW: SRC_W, srcH: SRC_H, panelAspect: ASPECT }), undefined);
});

test("planCrop: isolated false hits are ignored", () => {
  const dets = [...face(640, 300, 0, 10), { t: 3, x: 100, y: 600, size: 200, score: 7, motion: 9 }];
  const p = plan(dets);
  assert.equal(p.intervals.length, 1);
  assert.ok(Math.abs(p.intervals[0].x + p.w / 2 - 640) <= 2);
  assert.equal(p.h, 288);
});

test("cropOrigin clamps at the frame edges and returns even numbers", () => {
  assert.deepEqual(cropOrigin(10, 10, 400, 300, 1280, 720), { x: 0, y: 0 });
  const far = cropOrigin(1275, 715, 400, 300, 1280, 720);
  assert.deepEqual(far, { x: 880, y: 420 });
  const mid = cropOrigin(641, 301, 401, 301, 1280, 720);
  assert.equal(mid.x % 2, 0);
  assert.equal(mid.y % 2, 0);
});

test("cropSize keeps the panel's aspect ratio, even when the width would not fit", () => {
  // A 4:3 source with a wide panel: the width is limited by the frame, so the height shrinks to match.
  const s = cropSize(500, 1024, 768, 1.6);
  assert.equal(s.w, 1024);
  assert.ok(Math.abs(s.w / s.h - 1.6) < 0.01);
  assert.equal(s.h % 2, 0);
});

test("simplifyIntervals joins equal positions and merges the shortest down to the limit", () => {
  const same: CropInterval[] = [{ from: 0, to: 2, x: 4, y: 6 }, { from: 2, to: 5, x: 4, y: 6 }];
  assert.deepEqual(simplifyIntervals(same), [{ from: 0, to: 5, x: 4, y: 6 }]);

  const many: CropInterval[] = [];
  for (let i = 0; i < 100; i++) many.push({ from: i, to: i + 1 + (i === 50 ? 5 : 0), x: i % 2 ? 100 : 200, y: i });
  // Shift later intervals so they stay contiguous.
  let at = 0;
  for (const iv of many) {
    const len = iv.to - iv.from;
    iv.from = at;
    iv.to = at + len;
    at += len;
  }
  const out = simplifyIntervals(many, 60);
  assert.equal(out.length, 60);
  assert.equal(out[0].from, 0);
  assert.equal(out[out.length - 1].to, at);
  for (let i = 1; i < out.length; i++) assert.equal(out[i].from, out[i - 1].to);
  // The one long interval survives.
  assert.ok(out.some((iv) => iv.to - iv.from >= 6));
});

test("planCrop caps a clip with many speaker turns at 60 intervals", () => {
  const dets: FaceDet[] = [];
  const cuts: number[] = [];
  for (let i = 0; i < 100; i++) {
    cuts.push(i * 1.5);
    dets.push(...face(i % 2 ? 300 : 900, 300, i * 1.5, (i + 1) * 1.5));
  }
  const p = plan(dets, cuts.slice(1), 150);
  assert.ok(p.intervals.length <= 60);
  assert.equal(p.intervals[p.intervals.length - 1].to, 150);
});

test("buildTracks groups faces by position and weighs by frames x area", () => {
  const tracks = buildTracks([...face(300, 300, 0, 4, { size: 80 }), ...face(900, 300, 0, 4, { size: 80 }), ...face(300, 300, 0, 2, { size: 80 })].filter((d, i, a) => a.findIndex((e) => e.t === d.t && e.x === d.x) === i), 20);
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].dets.length, 20);
});

test("shotBounds ignores cuts at the very start, end and too close together", () => {
  assert.deepEqual(shotBounds([0.016, 4, 4.2, 9.9], 10), [0, 4, 10]);
});

test("cropExpression builds nested if/lt expressions", () => {
  const iv: CropInterval[] = [
    { from: 0, to: 2.5, x: 100, y: 40 },
    { from: 2.5, to: 6, x: 300, y: 60 },
    { from: 6, to: 8, x: 100, y: 40 },
  ];
  assert.equal(cropExpression(iv, "x"), "if(lt(t,2.5),100,if(lt(t,6),300,100))");
  assert.equal(cropExpression(iv, "y"), "if(lt(t,2.5),40,if(lt(t,6),60,40))");
  assert.equal(cropExpression([{ from: 0, to: 8, x: 12, y: 34 }], "x"), "12");
  assert.equal(
    cropFilter({ w: 400, h: 300, intervals: iv }),
    "crop=400:300:'if(lt(t,2.5),100,if(lt(t,6),300,100))':'if(lt(t,2.5),40,if(lt(t,6),60,40))'",
  );
});

// ---------- a moving speaker ----------

/** A face walking in a straight line from x0 to x1 across the shot. */
function walker(x0: number, x1: number, from: number, to: number, y = 300): FaceDet[] {
  return face(0, y, from, to).map((d) => ({ ...d, x: x0 + ((x1 - x0) * (d.t - from)) / (to - from) }));
}

/** Evaluates an ffmpeg crop expression (if/lt only, plus + - * /) at time t. */
function evalExpr(expr: string, t: number): number {
  return new Function("t", "if_", "lt", `return ${expr.replace(/\bif\(/g, "if_(")};`)(t, (c: boolean, a: number, b: number) => (c ? a : b), (a: number, b: number) => (a < b ? 1 : 0)) as number;
}

test("planCrop: a still speaker keeps the exact crop expression it always had", () => {
  // These strings were produced by the code before panning existed.
  assert.equal(cropFilter(plan(face(640, 300, 0, 10))), "crop=338:288:'472':'180'");
  assert.equal(
    cropFilter(plan([...face(300, 300, 0, 4), ...face(980, 280, 4, 10)], [4])),
    "crop=338:288:'if(lt(t,4),132,812)':'if(lt(t,4),180,160)'",
  );
  const left = (t: number) => (t < 4 || t >= 8 ? 6 : 1);
  const right = (t: number) => (t >= 4 && t < 8 ? 6 : 1);
  assert.equal(
    cropFilter(plan([...face(350, 300, 0, 12, { motion: left }), ...face(900, 300, 0, 12, { motion: right })], [], 12)),
    "crop=338:288:'if(lt(t,4.2),182,if(lt(t,8.2),732,182))':'if(lt(t,4.2),180,if(lt(t,8.2),180,180))'",
  );
});

test("planCrop: jitter of a few pixels stays one fixed interval", () => {
  const dets = face(640, 300, 0, 10).map((d) => ({ ...d, x: d.x + Math.sin(d.t * 9) * 6, y: d.y + Math.cos(d.t * 7) * 5 }));
  const p = plan(dets);
  assert.equal(p.intervals.length, 1);
  assert.equal(p.intervals[0].x2, undefined);
  assert.equal(cropFilter(p), "crop=338:288:'472':'180'");
});

test("planCrop: a speaker who walks across the shot stays in the close-up from start to end", () => {
  const p = plan(walker(200, 1080, 0, 10));
  assert.ok(p.intervals.length >= 8 && p.intervals.length <= 12, `${p.intervals.length} intervals`);
  assert.ok(p.intervals.some((iv) => iv.x2 !== undefined), "has panning intervals");
  for (const t of [0.2, 2.5, 5, 7.5, 9.8]) {
    const faceX = 200 + 88 * t;
    const o = cropOriginAt(p, t);
    assert.ok(faceX >= o.x + 0.2 * p.w && faceX <= o.x + 0.8 * p.w, `t=${t}: face ${faceX} outside crop ${o.x}..${o.x + p.w}`);
    // The ffmpeg expression gives the same value as the plan.
    assert.ok(Math.abs(evalExpr(cropExpression(p.intervals, "x"), t) - o.x) < 0.01, `expression at ${t}`);
    assert.ok(Math.abs(evalExpr(cropExpression(p.intervals, "y"), t) - o.y) < 0.01);
  }
  // A pan, not jumps: the position changes a little between close samples and never leaps.
  for (let t = 0; t < 9.9; t += 0.1) assert.ok(Math.abs(cropOriginAt(p, t + 0.1).x - cropOriginAt(p, t).x) <= 40, `jump at ${t}`);
  // One crop size for the whole clip.
  assert.ok(cropFilter(p).startsWith("crop=338:288:"));
});

test("planCrop: a pan inside a turn is continuous, and the next turn still jumps", () => {
  const p = plan([...walker(200, 700, 0, 5), ...face(1000, 300, 5, 10)], [5]);
  const at = (t: number) => cropOriginAt(p, t).x;
  assert.ok(Math.abs(at(4.99) - at(4.5)) < 40);
  assert.ok(at(5.01) - at(4.99) > 100, "a hard cut still jumps");
});

test("panKeyframes: a sudden jump to another face is held, then approached no faster than one crop width per second", () => {
  const w = 338;
  const dets = [...face(200, 300, 0, 5), ...face(1000, 300, 5, 12)];
  const keys = panKeyframes(dets, 0, 12, 12, w);
  for (let i = 1; i < keys.length; i++) assert.ok(Math.hypot(keys[i].x - keys[i - 1].x, keys[i].y - keys[i - 1].y) <= w + 1e-6, `step ${i}`);
  // The first keyframe after the jump holds the old position.
  assert.ok(Math.abs(keys[5].x - 200) < 1, `held at ${keys[5].x}`);
  // Seen again, the new place is approached in steps of at most one crop width per second.
  assert.ok(keys[6].x > 200 && keys[6].x <= 200 + w + 1e-6);
  assert.ok(Math.abs(keys[12].x - 1000) < 1, `settled at ${keys[12].x}`);
  // A lone one-sample glitch is ignored altogether.
  const glitch = face(300, 300, 0, 10).map((d) => (d.t === 5 ? { ...d, x: 1100 } : d));
  const g = panKeyframes(glitch, 0, 10, 10, w);
  for (const k of g) assert.ok(Math.abs(k.x - 300) < 1);
});

test("panKeyframes: moves under 3% of the crop width hold the position", () => {
  const dets = walker(500, 506, 0, 10);
  const keys = panKeyframes(dets, 0, 10, 10, 338);
  assert.ok(keys.every((k) => k.x === keys[0].x));
});

test("planCrop: a long moving clip stays within 60 intervals and still tracks the face", () => {
  const p = plan(walker(100, 1180, 0, 150), [], 150);
  assert.ok(p.intervals.length <= 60, `${p.intervals.length} intervals`);
  assert.ok(p.intervals.length >= 40);
  for (const t of [1, 75, 149]) {
    const faceX = 100 + (1080 / 150) * t;
    const o = cropOriginAt(p, t);
    assert.ok(faceX >= o.x + 0.15 * p.w && faceX <= o.x + 0.85 * p.w, `t=${t}`);
  }
  assert.equal(p.intervals[p.intervals.length - 1].to, 150);
  for (let i = 1; i < p.intervals.length; i++) assert.equal(p.intervals[i].from, p.intervals[i - 1].to);
});

test("simplifyIntervals never joins or merges away a panning interval while fixed ones remain", () => {
  const pan: CropInterval = { from: 2, to: 4, x: 100, y: 10, x2: 200, y2: 10 };
  const joined = simplifyIntervals([{ from: 0, to: 2, x: 100, y: 10 }, pan, { from: 4, to: 6, x: 200, y: 10 }]);
  assert.equal(joined.length, 3);
  const merged = simplifyIntervals([{ from: 0, to: 0.5, x: 0, y: 0 }, pan, { from: 4, to: 8, x: 200, y: 10 }], 2);
  assert.equal(merged.length, 2);
  assert.ok(merged.some((iv) => iv.x2 === 200));
});

test("cropExpression: a panning interval is its start plus the distance times the share elapsed", () => {
  const iv: CropInterval[] = [
    { from: 0, to: 2, x: 100, y: 40, x2: 160, y2: 40 },
    { from: 2, to: 4, x: 160, y: 40, x2: 100, y2: 50 },
    { from: 4, to: 6, x: 100, y: 50, x2: 100, y2: 50 },
  ];
  assert.equal(cropExpression(iv, "x"), "if(lt(t,2),100+(60)*(t-0)/2,if(lt(t,4),160+(-60)*(t-2)/2,100))");
  assert.equal(cropExpression(iv, "y"), "if(lt(t,2),40,if(lt(t,4),40+(10)*(t-2)/2,50))");
  assert.equal(cropExpression([iv[1]], "x"), "160+(-60)*(t-2)/2");
});

// ---------- manual focus ----------

test("parseFocus accepts names, x,y strings and objects, and rejects the rest", () => {
  assert.equal(parseFocus(undefined), undefined);
  assert.equal(parseFocus("left"), "left");
  assert.deepEqual(parseFocus("0.3,0.45"), { x: 0.3, y: 0.45 });
  assert.deepEqual(parseFocus({ x: 0.5, y: 0 }), { x: 0.5, y: 0 });
  assert.throws(() => parseFocus("middle"), /focus must be/);
  assert.throws(() => parseFocus({ x: 2, y: 0.5 }), /focus must be/);
});

test("focusPlan moves the crop with the chosen side, crop height 55% of the frame", () => {
  const at = (f: Parameters<typeof focusPlan>[0]) => focusPlan(f, 10, SRC_W, SRC_H, ASPECT);
  const left = at("left");
  const centre = at("center");
  const right = at("right");
  assert.equal(left.h, Math.floor((SRC_H * 0.55) / 2) * 2);
  assert.ok(left.intervals[0].x < centre.intervals[0].x && centre.intervals[0].x < right.intervals[0].x);
  assert.ok(Math.abs(left.intervals[0].x + left.w / 2 - 0.25 * SRC_W) <= 2);
  const point = at({ x: 0.9, y: 0.2 });
  assert.equal(point.intervals[0].x, Math.floor((SRC_W - point.w) / 2) * 2); // 90% across: clamped at the right edge
  assert.equal(point.intervals[0].y, 0); // the crop centre is 20% down: clamped at the top
  assert.deepEqual([point.intervals[0].from, point.intervals[0].to], [0, 10]);
});

// ---------- mouth motion ----------

test("boxMotion: still frames give 0, a drift is ignored, a changed patch is not", () => {
  const w = 60;
  const h = 40;
  const noise = (x: number, y: number) => ((x * 37 + y * 91 + ((x * y) % 7) * 13) % 200) + 20;
  const make = (shift: number, patch = false) => {
    const pixels = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) pixels[y * w + x] = patch && x > 20 && x < 40 && y > 15 && y < 30 ? 255 : noise(x - shift, y);
    return { pixels, width: w, height: h };
  };
  assert.equal(boxMotion(make(0), make(0), 15, 10, 45, 30), 0);
  assert.ok(boxMotion(make(2), make(0), 15, 10, 45, 30) < 1); // drifted by 2 px: aligned away
  assert.ok(boxMotion(make(0, true), make(0), 15, 10, 45, 30) > 20);
});

// ---------- small faces (second pass) ----------

test("planCrop: on a long shot the keyframes that matter are kept, so a brief move is followed", () => {
  // 150 s: still at x=500, a 2 s move of 420 px (210 px/s) starting at 68 s, then still at x=920.
  const path = (t: number) => (t < 68 ? 500 : t > 70 ? 920 : 500 + 210 * (t - 68));
  const dets = face(0, 300, 0, 150).map((d) => ({ ...d, x: path(d.t) }));
  const p = plan(dets, [], 150);
  assert.ok(p.intervals.length <= 60, `${p.intervals.length} intervals`);
  for (let t = 0.5; t < 150; t += 0.5) {
    const o = cropOriginAt(p, t);
    const faceX = path(t);
    assert.ok(faceX >= o.x + 0.15 * p.w && faceX <= o.x + 0.85 * p.w, `t=${t}: face ${faceX} vs crop ${o.x}..${o.x + p.w}`);
  }
  // A speaker who keeps moving for the whole shot still fits in 60 intervals.
  const wobble = face(0, 300, 0, 150).map((d) => ({ ...d, x: 640 + 420 * Math.sin(d.t / 4) }));
  const q = plan(wobble, [], 150);
  assert.ok(q.intervals.length <= 60, `${q.intervals.length} intervals`);
  assert.equal(q.intervals[q.intervals.length - 1].to, 150);
  for (let i = 1; i < q.intervals.length; i++) assert.equal(q.intervals[i].from, q.intervals[i - 1].to);
});

test("buildTracks: a track of small faces needs 3 sightings, even in a short shot", () => {
  const small = (t: number, x = 480): FaceDet => ({ t, x, y: 400, size: 70, score: 6, small: true });
  assert.equal(buildTracks([small(0), small(0.4)], 5).length, 0, "two sightings in a 1 s shot");
  assert.equal(buildTracks([small(0), small(0.4), small(0.8)], 5).length, 1);
  // Scattered hits at different places never join up.
  assert.equal(buildTracks([small(0, 100), small(0.4, 700), small(0.8, 1500)], 25).length, 0);
  // Normal faces still count after one sighting in a short shot.
  assert.equal(buildTracks([{ t: 0, x: 480, y: 400, size: 70, score: 6 }], 5).length, 1);
});

test("planCrop: small faces found in the wide shots aim the close-up at them", () => {
  const woman = (from: number, to: number) => face(480, 420, from, to, { size: 105 }).map((d, i) => ({ ...d, motion: undefined, small: true, t: d.t + 0 * i }));
  const dets = [...face(960, 400, 0, 4, { size: 420 }), ...woman(4, 9).filter((_, i) => i % 2 === 0)];
  const p = planCrop({ dets, cuts: [4], duration: 9, srcW: 1920, srcH: 1080, panelAspect: ASPECT })!;
  assert.equal(p.intervals.length, 2);
  // The wide shot (4-9 s) is aimed at the face on the left, not at the middle of the table.
  assert.ok(p.intervals[1].x + p.w / 2 < 900, `close-up centre ${p.intervals[1].x + p.w / 2}`);
});

test("facelessRanges: only shots without a face track, every 2nd frame, thinner when over the budget", () => {
  // Shots 0-10 and 14-20 have a face; 10-14 has none.
  const dets = [...face(640, 300, 0, 10), ...face(640, 300, 14, 20)];
  assert.deepEqual(facelessRanges(dets, [10, 14], 20), [{ from: 50, to: 70, stride: 2 }]);
  // Shots are cut on frame numbers of the 5 fps grid: 5.4 s is frame 27.
  assert.deepEqual(facelessRanges([...face(640, 300, 0, 5.4), ...face(640, 300, 8, 20)], [5.4, 8], 20), [{ from: 27, to: 40, stride: 2 }]);
  // No cuts and no face at all: one range over the whole clip.
  assert.deepEqual(facelessRanges([], [], 4), [{ from: 0, to: 21, stride: 2 }]);
  assert.deepEqual(facelessRanges(face(640, 300, 0, 4), [], 4), []);
  // A clip that is faceless all the way is thinned to about 1.25 frames per second (every 4th frame of the 5 fps grid).
  const looked = (r: { from: number; to: number; stride: number }[]) => r.reduce((m, x) => m + Math.ceil((x.to - x.from) / x.stride), 0);
  const long = facelessRanges([], [], 60);
  assert.ok(looked(long) <= 60 * 1.25 + 1 && looked(long) >= 60 * 1.25 * 0.7, `${looked(long)} frames`);
  assert.ok([4, 5].includes(facelessRanges([], [], 600)[0].stride));
});
