/**
 * The "stack" layout: the whole source frame on top, a close-up of the
 * speaker below it. This file turns face detections into a crop plan (where
 * the close-up looks, and when it moves) and into ffmpeg crop expressions.
 * Everything except `analyzeClip` is pure and tested offline.
 *
 * The close-up never replaces the full frame, so nothing on screen is hidden:
 * `layout: "stack"` only fills the empty space of a widescreen clip.
 */
import {
  decodeGrayFrames, decodeSelectedFrames, detectFaces, detectSmallFaces, DETECT_FPS, loadFaceCascade, SMALL_DETECT_WIDTH,
  type FrameRange, type GrayImage,
} from "./face.js";

export type Focus = "left" | "center" | "right" | { x: number; y: number };

/** One face in one sampled frame, in source-video pixels. `motion` is how much the mouth area changed since the previous sample. */
export interface FaceDet {
  t: number;
  x: number;
  y: number;
  size: number;
  score: number;
  motion?: number;
  /** Found by the second, small-face pass (no mouth motion is measured for these). */
  small?: boolean;
}

export interface CropInterval {
  from: number;
  to: number;
  x: number;
  y: number;
  /** Where a panning interval ends; the crop moves in a straight line from (x, y) to here. Fixed intervals leave these out. */
  x2?: number;
  y2?: number;
}

export interface CropPlan {
  w: number;
  h: number;
  /** Contiguous from 0 to the clip duration; the crop jumps at each boundary. */
  intervals: CropInterval[];
}

export interface PlanInput {
  dets: FaceDet[];
  /** Hard cut times in seconds. */
  cuts: number[];
  duration: number;
  srcW: number;
  srcH: number;
  /** Width / height of the close-up panel. */
  panelAspect: number;
  /** Seconds between sampled frames. Default 1 / DETECT_FPS. */
  sampleDt?: number;
}

// Tuned on NASA footage (see docs): the values the brief asked for unless noted.
export const FACE_FILL = 0.4; // the face is about this fraction of the panel height
export const FACE_CENTRE_Y = 0.42; // the face centre sits this far down the panel (a little above the middle)
export const MIN_CROP = 0.4; // crop height limits, as a fraction of the source height
export const COMPARABLE = 2; // tracks within this factor of the best weight are candidates for "who is speaking"
export const MOTION_WINDOW = 1.5; // seconds
export const MOTION_RATIO = 1.3;
export const MIN_MOTION = 0.25; // gray levels; below this a mouth is treated as still
export const HOLD = 2; // seconds a speaker choice is kept
export const MAX_INTERVALS = 60;
/** A speaker turn is a pan only when the smoothed face centre strays this far (share of the crop width / height) from the turn's median. */
export const PAN_TRIGGER = 0.15;
export const PAN_SMOOTH = 1.5; // seconds: median window over the face centres
export const PAN_KEY_SPACING = 1; // seconds between keyframes (wider on long clips, to stay within MAX_INTERVALS)
export const PAN_MIN_MOVE = 0.03; // moves smaller than this share of the crop width are jitter: hold
export const PAN_MAX_SPEED = 1; // crop widths per second; a faster jump is a detector switching faces
export const PAN_STEADY = 0.1; // a far-off face seen twice within this share of the crop width is really there
const MIN_CUT_GAP = 0.5;
export const MIN_SMALL_FRAMES = 3; // sightings a track of small faces needs
export const CENTRE_AFTER = 1; // a shot with no face this long (seconds) centres the close-up; shorter ones keep the last position
/** The second pass looks at no more than this many frames per second of clip (it is the slow part). */
export const SMALL_PASS_FPS = 1.25;
/** ... but never fewer than this many frames, so a short clip still gets a fair look. */
const MIN_SMALL_BUDGET = 12;
/** The second pass looks at every 2nd sampled frame (2.5 fps) at most. */
const SMALL_MIN_STRIDE = 2;

const even = (n: number) => Math.round(n / 2) * 2;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---------- shots ----------

/** Shot boundaries: [0, ...usable cuts, duration]. Cuts too close to an edge or to each other are ignored. */
export function shotBounds(cuts: number[], duration: number): number[] {
  const bounds = [0];
  for (const c of [...cuts].sort((a, b) => a - b))
    if (c - bounds[bounds.length - 1] >= MIN_CUT_GAP && duration - c >= MIN_CUT_GAP) bounds.push(c);
  bounds.push(duration);
  return bounds;
}

// ---------- tracks ----------

export interface Track {
  dets: FaceDet[];
  weight: number;
}

/**
 * Groups one shot's detections into per-person tracks by position: a face
 * joins the nearest track whose last face is less than half a face width away.
 * A track's weight is frames seen x median face area. Tracks seen in too few
 * frames (usually false hits) are dropped.
 */
export function buildTracks(dets: FaceDet[], shotFrames: number): Track[] {
  const tracks: FaceDet[][] = [];
  const byTime = new Map<number, FaceDet[]>();
  for (const d of dets) byTime.set(d.t, [...(byTime.get(d.t) ?? []), d]);
  for (const t of [...byTime.keys()].sort((a, b) => a - b)) {
    const used = new Set<FaceDet[]>();
    for (const d of byTime.get(t)!.sort((a, b) => b.score - a.score)) {
      let best: FaceDet[] | undefined;
      let bestDist = Infinity;
      for (const tr of tracks) {
        const last = tr[tr.length - 1];
        const dist = Math.hypot(last.x - d.x, last.y - d.y);
        if (!used.has(tr) && d.t - last.t <= 1 && dist < 0.5 * Math.max(d.size, last.size) && dist < bestDist) {
          best = tr;
          bestDist = dist;
        }
      }
      if (best) {
        best.push(d);
        used.add(best);
      } else {
        const tr = [d];
        tracks.push(tr);
        used.add(tr);
      }
    }
  }
  const minFrames = clamp(Math.round(shotFrames * 0.2), 1, 3);
  return tracks
    // Small faces are noisier: a track of them needs 3 sightings, however short the shot.
    .filter((tr) => tr.length >= (tr[0].small ? Math.max(minFrames, MIN_SMALL_FRAMES) : minFrames))
    .map((tr) => ({ dets: tr, weight: tr.length * median(tr.map((d) => d.size)) ** 2 }))
    .sort((a, b) => b.weight - a.weight);
}

const trackCentre = (tr: Track) => ({ x: median(tr.dets.map((d) => d.x)), y: median(tr.dets.map((d) => d.y)) });

/** Mean mouth motion of a track in a window centred on time `t`; 0 when there is no measurement. */
function windowMotion(tr: Track, t: number): number {
  const vals = tr.dets.filter((d) => d.motion !== undefined && Math.abs(d.t - t) <= MOTION_WINDOW / 2).map((d) => d.motion!);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
}

export interface Segment {
  from: number;
  to: number;
  track: Track;
}

/**
 * Splits a shot into speaker turns. One track (or one clearly dominant track)
 * gives a single segment. With several comparable tracks the one whose mouth
 * area moves clearly more (ratio > 1.3 over a 1.5 s window) takes over, but
 * never within 2 s of the last change (or of the end of the shot), so the close-up does not flicker.
 */
export function speakerSegments(tracks: Track[], from: number, to: number, dt: number): Segment[] {
  if (!tracks.length) return [];
  const best = tracks[0].weight;
  const candidates = tracks.filter((t) => t.weight * COMPARABLE >= best);
  if (candidates.length < 2) return [{ from, to, track: tracks[0] }];

  const segs: Segment[] = [];
  let cur = candidates[0];
  let segStart = from;
  let lastSwitch = from;
  for (let t = from + dt; t < to; t += dt) {
    const m = candidates.map((c) => windowMotion(c, t));
    const bi = m.indexOf(Math.max(...m));
    const next = candidates[bi];
    const curM = m[candidates.indexOf(cur)];
    if (next !== cur && t - lastSwitch >= HOLD && to - t >= HOLD && m[bi] >= MIN_MOTION && m[bi] > MOTION_RATIO * curM) {
      segs.push({ from: segStart, to: t, track: cur });
      cur = next;
      segStart = t;
      lastSwitch = t;
    }
  }
  segs.push({ from: segStart, to, track: cur });
  return segs;
}

// ---------- crop plan ----------

/** Crop height for a given panel aspect: the face fills 40% of the panel, within 40%..100% of the source height. */
export function cropSize(faceHeight: number, srcW: number, srcH: number, panelAspect: number, heightFraction?: number) {
  let h = heightFraction !== undefined ? srcH * heightFraction : faceHeight / FACE_FILL;
  h = clamp(h, srcH * MIN_CROP, srcH);
  let w = h * panelAspect;
  if (w > srcW) {
    w = srcW;
    h = w / panelAspect;
  }
  return { w: Math.max(2, Math.floor(w / 2) * 2), h: Math.max(2, Math.floor(h / 2) * 2) };
}

/** Top-left of a crop that puts the point (cx, cy) at the face position of the panel, kept inside the frame. */
export function cropOrigin(cx: number, cy: number, w: number, h: number, srcW: number, srcH: number, faceAtY = FACE_CENTRE_Y) {
  const x = clamp(Math.round((cx - w / 2) / 2) * 2, 0, Math.floor((srcW - w) / 2) * 2);
  const y = clamp(Math.round((cy - faceAtY * h) / 2) * 2, 0, Math.floor((srcH - h) / 2) * 2);
  return { x, y };
}

/** True when the interval moves the crop (its end differs from its start). */
const isPan = (iv: CropInterval) => (iv.x2 !== undefined && iv.x2 !== iv.x) || (iv.y2 !== undefined && iv.y2 !== iv.y);

/** Joins intervals with the same crop position, then merges the shortest ones until at most `max` remain. */
export function simplifyIntervals(intervals: CropInterval[], max = MAX_INTERVALS): CropInterval[] {
  const out: CropInterval[] = [];
  for (const iv of intervals) {
    const prev = out[out.length - 1];
    if (prev && prev.x === iv.x && prev.y === iv.y && !isPan(prev) && !isPan(iv)) prev.to = iv.to;
    else out.push({ ...iv });
  }
  while (out.length > max) {
    // A panning interval is merged away only when nothing else is left to merge, so its motion survives.
    const pool = out.some((iv) => !isPan(iv)) ? (iv: CropInterval) => !isPan(iv) : () => true;
    let k = out.findIndex(pool);
    for (let i = k + 1; i < out.length; i++) if (pool(out[i]) && out[i].to - out[i].from < out[k].to - out[k].from) k = i;
    // Absorb the shortest into its longer neighbour, which keeps its own position.
    const left = out[k - 1];
    const right = out[k + 1];
    const intoLeft = left && (!right || left.to - left.from >= right.to - right.from);
    if (intoLeft) left.to = out[k].to;
    else right.from = out[k].from;
    out.splice(k, 1);
  }
  return out;
}

// ---------- following a moving speaker ----------

interface Pt { x: number; y: number }

/** Median face centre over a window of PAN_SMOOTH seconds around `t`; the nearest sighting when the window is empty. */
function smoothedCentre(dets: FaceDet[], t: number): Pt {
  let near = dets.filter((d) => Math.abs(d.t - t) <= PAN_SMOOTH / 2 + 1e-9);
  if (!near.length) {
    let best = dets[0];
    for (const d of dets) if (Math.abs(d.t - t) < Math.abs(best.t - t)) best = d;
    near = [best];
  }
  return { x: median(near.map((d) => d.x)), y: median(near.map((d) => d.y)) };
}

/**
 * Does the speaker really move inside this turn? True when the smoothed face
 * centre leaves the turn's median by more than 15% of the crop width or height.
 * A speaker who only sways or fidgets stays under it and keeps one fixed crop.
 */
export function isPanning(dets: FaceDet[], w: number, h: number): boolean {
  if (dets.length < 2) return false;
  const mx = median(dets.map((d) => d.x));
  const my = median(dets.map((d) => d.y));
  return dets.some((d) => {
    const c = smoothedCentre(dets, d.t);
    return Math.abs(c.x - mx) > PAN_TRIGGER * w || Math.abs(c.y - my) > PAN_TRIGGER * h;
  });
}

/**
 * Face centres at `n + 1` evenly spaced times from `from` to `to`, smoothed, with jitter and
 * face-switches ignored: a step under 3% of the crop width holds the position, a step faster
 * than one crop width per second is held until the new place is seen twice, then approached
 * at that top speed.
 */
export function panKeyframes(dets: FaceDet[], from: number, to: number, n: number, w: number): { t: number; x: number; y: number }[] {
  const keys: { t: number; x: number; y: number }[] = [];
  let cur: Pt | undefined;
  let pending: Pt | undefined;
  for (let j = 0; j <= n; j++) {
    const t = from + ((to - from) * j) / n;
    const cand = smoothedCentre(dets, t);
    if (!cur) cur = cand;
    else {
      const d = Math.hypot(cand.x - cur.x, cand.y - cur.y);
      const maxStep = PAN_MAX_SPEED * w * ((to - from) / n);
      if (d < PAN_MIN_MOVE * w) {
        // jitter: hold
      } else if (d <= maxStep) {
        cur = cand;
        pending = undefined;
      } else if (pending && Math.hypot(cand.x - pending.x, cand.y - pending.y) <= PAN_STEADY * w) {
        cur = { x: cur.x + ((cand.x - cur.x) * maxStep) / d, y: cur.y + ((cand.y - cur.y) * maxStep) / d };
        pending = cand;
      } else pending = cand;
    }
    keys.push({ t, x: cur.x, y: cur.y });
  }
  return keys;
}

/** Where the crop's top-left corner is at time `t`: the same value the ffmpeg expression gives. */
export function cropOriginAt(plan: CropPlan, t: number): Pt {
  const iv = plan.intervals.find((i) => t < i.to) ?? plan.intervals[plan.intervals.length - 1];
  const f = iv.to > iv.from ? clamp((t - iv.from) / (iv.to - iv.from), 0, 1) : 0;
  return { x: iv.x + ((iv.x2 ?? iv.x) - iv.x) * f, y: iv.y + ((iv.y2 ?? iv.y) - iv.y) * f };
}

/** A pan keyframe: a time and the crop's top-left corner then. */
interface PanKey { t: number; x: number; y: number }

/**
 * Drops `count` keyframes from the turns, one at a time: always an interior one (never the first or last
 * of a turn) that lies closest to the straight line, in time, between its two neighbours. So keyframes stay
 * where the motion starts, stops or turns, and go where the speaker stands still or moves steadily.
 * Ties go to the earliest. The turns are changed in place.
 */
function dropKeyframes(turns: PanKey[][], count: number): void {
  for (; count > 0; count--) {
    let best: { turn: PanKey[]; at: number } | undefined;
    let bestCost = Infinity;
    for (const turn of turns) {
      for (let j = 1; j < turn.length - 1; j++) {
        const [a, k, b] = [turn[j - 1], turn[j], turn[j + 1]];
        const f = b.t > a.t ? (k.t - a.t) / (b.t - a.t) : 0;
        const cost = Math.hypot(k.x - (a.x + (b.x - a.x) * f), k.y - (a.y + (b.y - a.y) * f));
        if (cost < bestCost) {
          bestCost = cost;
          best = { turn, at: j };
        }
      }
    }
    if (!best) return;
    best.turn.splice(best.at, 1);
  }
}

/** Turns detections into a crop plan, or undefined when no usable face was found anywhere. */
export function planCrop(input: PlanInput): CropPlan | undefined {
  const { srcW, srcH, duration, panelAspect } = input;
  const dt = input.sampleDt ?? 1 / DETECT_FPS;
  const bounds = shotBounds(input.cuts, duration);

  interface Raw { from: number; to: number; cx?: number; cy?: number; dets?: FaceDet[] }
  const raws: Raw[] = [];
  const faceSizes: number[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const [from, to] = [bounds[i], bounds[i + 1]];
    const last = i === bounds.length - 2;
    const inShot = detsInShot(input.dets, from, to, last);
    const tracks = buildTracks(inShot, Math.max(1, Math.round((to - from) / dt)));
    const segs = speakerSegments(tracks, from, to, dt);
    if (!segs.length) raws.push({ from, to });
    for (const s of segs) {
      const c = trackCentre(s.track);
      raws.push({ from: s.from, to: s.to, cx: c.x, cy: c.y, dets: s.track.dets.filter((d) => d.t >= s.from - 1e-9 && d.t < s.to) });
      faceSizes.push(...s.track.dets.filter((d) => d.t >= s.from && d.t < s.to + dt).map((d) => d.size));
    }
  }
  if (!faceSizes.length) return undefined;

  const { w, h } = cropSize(median(faceSizes), srcW, srcH, panelAspect);
  const centre = cropOrigin(srcW / 2, srcH / 2, w, h, srcW, srcH, 0.5);
  let prev = centre;
  // Turns where the speaker really moves are followed with a pan; every other turn keeps one fixed position.
  const panning = raws.map((r) => r.cx !== undefined && r.dets !== undefined && isPanning(r.dets, w, h));
  // Every panning turn gets keyframes about every second. When that would pass the interval limit, the
  // keyframes that matter least are dropped (see dropKeyframes), so the ones where the motion starts and stops stay.
  const turnKeys = new Map<number, PanKey[]>();
  raws.forEach((r, i) => {
    if (!panning[i]) return;
    const n = Math.max(1, Math.floor((r.to - r.from) / PAN_KEY_SPACING));
    turnKeys.set(i, panKeyframes(r.dets!, r.from, r.to, n, w).map((k) => ({ ...k, ...cropOrigin(k.x, k.y, w, h, srcW, srcH) })));
  });
  let total = raws.length;
  for (const keys of turnKeys.values()) total += keys.length - 2;
  dropKeyframes([...turnKeys.values()], total - MAX_INTERVALS);
  const intervals: CropInterval[] = [];
  raws.forEach((r, i) => {
    const keys = turnKeys.get(i);
    if (keys) {
      const n = keys.length - 1;
      for (let j = 0; j < n; j++) {
        const [a, b] = [keys[j], keys[j + 1]];
        const iv: CropInterval = { from: a.t, to: b.t, x: a.x, y: a.y };
        if (b.x !== a.x || b.y !== a.y) [iv.x2, iv.y2] = [b.x, b.y];
        intervals.push(iv);
      }
      prev = { x: keys[n].x, y: keys[n].y };
      intervals[intervals.length - 1].to = r.to;
      return;
    }
    if (r.cx !== undefined && r.cy !== undefined) prev = cropOrigin(r.cx, r.cy, w, h, srcW, srcH);
    // No face: after a camera cut the last position points at nothing in particular, so a real shot
    // looks at the middle of the frame; a flash cut keeps the last position (no double jump).
    else if (r.to - r.from >= CENTRE_AFTER) prev = centre;
    intervals.push({ from: r.from, to: r.to, x: prev.x, y: prev.y });
  });
  return { w, h, intervals: simplifyIntervals(intervals) };
}

/** The crop plan for a manual `focus`: one fixed crop for the whole clip. */
export function focusPlan(focus: Focus, duration: number, srcW: number, srcH: number, panelAspect: number): CropPlan {
  const { w, h } = cropSize(0, srcW, srcH, panelAspect, 0.55);
  let origin: { x: number; y: number };
  if (typeof focus === "string") {
    // The face is assumed at 25 / 50 / 75% of the width and 40% of the height.
    const fx = focus === "left" ? 0.25 : focus === "right" ? 0.75 : 0.5;
    origin = cropOrigin(fx * srcW, 0.4 * srcH, w, h, srcW, srcH);
  } else {
    // An explicit point is the centre of the crop.
    origin = cropOrigin(focus.x * srcW, focus.y * srcH, w, h, srcW, srcH, 0.5);
  }
  return { w, h, intervals: [{ from: 0, to: duration, ...origin }] };
}

/** Checks a focus value (from JSON or the CLI). Returns it typed, or throws a message for the user. */
export function parseFocus(value: unknown): Focus | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "left" || value === "center" || value === "right") return value;
  if (typeof value === "string") {
    const m = value.match(/^\s*([0-9.]+)\s*,\s*([0-9.]+)\s*$/);
    if (m) return parseFocus({ x: Number(m[1]), y: Number(m[2]) });
  } else if (typeof value === "object") {
    const { x, y } = value as { x?: unknown; y?: unknown };
    if (typeof x === "number" && typeof y === "number" && x >= 0 && x <= 1 && y >= 0 && y <= 1) return { x, y };
  }
  throw new Error('focus must be "left", "center", "right" or {x, y} with x and y between 0 and 1.');
}

// ---------- ffmpeg expressions ----------

const num = (n: number) => String(Math.round(n * 1000) / 1000);

/**
 * `if(lt(t,T1),V1,if(lt(t,T2),V2,...Vn))` for one coordinate. The caller quotes
 * it ('...') inside the filtergraph so the commas are not read as filter separators.
 */
export function cropExpression(intervals: CropInterval[], axis: "x" | "y"): string {
  // A fixed interval is its position; a panning one is the start plus the distance times the share of the interval elapsed.
  const value = (iv: CropInterval) => {
    const end = axis === "x" ? iv.x2 : iv.y2;
    if (end === undefined || end === iv[axis]) return String(iv[axis]);
    return `${iv[axis]}+(${end - iv[axis]})*(t-${num(iv.from)})/${num(iv.to - iv.from)}`;
  };
  let expr = value(intervals[intervals.length - 1]);
  for (let i = intervals.length - 2; i >= 0; i--) expr = `if(lt(t,${num(intervals[i].to)}),${value(intervals[i])},${expr})`;
  return expr;
}

/** The ffmpeg `crop` filter for a plan. */
export function cropFilter(plan: CropPlan): string {
  return `crop=${plan.w}:${plan.h}:'${cropExpression(plan.intervals, "x")}':'${cropExpression(plan.intervals, "y")}'`;
}

// ---------- analysing a real clip ----------

/**
 * How much the pixels in a box changed between two gray frames: the mean
 * absolute difference after the best small shift (up to `reach` pixels each way),
 * so a head or camera drifting a few pixels does not count as a moving mouth.
 */
export function boxMotion(a: GrayImage, b: GrayImage, x0: number, y0: number, x1: number, y1: number, reach = 4): number {
  const xa = Math.max(0, Math.floor(x0));
  const xb = Math.min(a.width, Math.ceil(x1));
  const ya = Math.max(0, Math.floor(y0));
  const yb = Math.min(a.height, Math.ceil(y1));
  let best = Infinity;
  for (let dy = -reach; dy <= reach; dy++)
    for (let dx = -reach; dx <= reach; dx++) {
      let sum = 0;
      let n = 0;
      for (let y = Math.max(ya, -dy); y < Math.min(yb, b.height - dy); y++)
        for (let x = Math.max(xa, -dx); x < Math.min(xb, b.width - dx); x++) {
          sum += Math.abs(a.pixels[y * a.width + x] - b.pixels[(y + dy) * b.width + x + dx]);
          n++;
        }
      if (n) best = Math.min(best, sum / n);
    }
  return Number.isFinite(best) ? best : 0;
}

/** Detections that fall in the shot [from, to) (the last shot includes its end). */
function detsInShot(dets: FaceDet[], from: number, to: number, last: boolean): FaceDet[] {
  return dets.filter((d) => d.t >= from && (last ? d.t <= to : d.t < to));
}

/**
 * The frame ranges the second pass looks at: the shots where no face track exists yet, every
 * 2nd sampled frame, or sparser when that would be more than about 1.25 frames per second of
 * clip (the pass costs about 0.13 s per frame on a laptop).
 */
export function facelessRanges(dets: FaceDet[], cuts: number[], duration: number, dt = 1 / DETECT_FPS): FrameRange[] {
  const bounds = shotBounds(cuts, duration);
  const ranges: FrameRange[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const [from, to] = [bounds[i], bounds[i + 1]];
    const last = i === bounds.length - 2;
    if (buildTracks(detsInShot(dets, from, to, last), Math.max(1, Math.round((to - from) / dt))).length) continue;
    const first = Math.max(0, Math.ceil(from / dt - 1e-6));
    const end = last ? Math.floor(to / dt + 1e-6) + 1 : Math.ceil(to / dt - 1e-6);
    if (end > first) ranges.push({ from: first, to: end, stride: 1 });
  }
  const frames = ranges.reduce((n, r) => n + (r.to - r.from), 0);
  const budget = Math.max(MIN_SMALL_BUDGET, Math.ceil(duration * SMALL_PASS_FPS));
  const stride = Math.max(SMALL_MIN_STRIDE, Math.ceil(frames / budget));
  return ranges.map((r) => ({ ...r, stride }));
}

export interface ClipAnalysis {
  dets: FaceDet[];
  cuts: number[];
  frames: number;
  /** Frames the small-face pass looked at, and how many faces it found. */
  smallFrames?: number;
}

/**
 * Decodes the clip at 5 frames per second, finds faces in every frame and
 * measures mouth-area motion for each. Coordinates are scaled to source pixels.
 * Slow (ffmpeg and the detector): the caller runs it inside the shared limiter.
 */
export async function analyzeClip(src: string, trim: number, srcW: number, srcH: number, duration?: number): Promise<ClipAnalysis> {
  const cascade = loadFaceCascade();
  const dets: FaceDet[] = [];
  let prev: GrayImage | undefined;
  let frames = 0;
  const { cuts } = await decodeGrayFrames(src, trim, srcW, srcH, (img, i) => {
    frames = i + 1;
    const t = i / DETECT_FPS;
    const k = srcW / img.width;
    for (const f of detectFaces(img, cascade)) {
      // The lower half of the face box holds the mouth; the middle 70% avoids cheeks and background.
      const motion = prev ? boxMotion(img, prev, f.x - 0.35 * f.size, f.y, f.x + 0.35 * f.size, f.y + 0.5 * f.size) : undefined;
      dets.push({ t, x: f.x * k, y: f.y * k, size: f.size * k, score: f.score, motion });
    }
    prev = img;
  });
  // A sample right after a hard cut compares two different shots: its motion means nothing.
  for (const d of dets) if (d.motion !== undefined && cuts.some((c) => c > d.t - 1 / DETECT_FPS && c <= d.t)) d.motion = undefined;

  // Second pass, only for shots without a face: a wide shot of two people has faces the first pass cannot see.
  const ranges = facelessRanges(dets, cuts, duration ?? frames / DETECT_FPS);
  let smallFrames = 0;
  if (ranges.length) {
    const k = srcW / SMALL_DETECT_WIDTH;
    try {
      await decodeSelectedFrames(src, trim, srcW, srcH, ranges, SMALL_DETECT_WIDTH, (img, n) => {
        smallFrames++;
        for (const f of detectSmallFaces(img, cascade)) dets.push({ t: n / DETECT_FPS, x: f.x * k, y: f.y * k, size: f.size * k, score: f.score, small: true });
      });
    } catch (e) {
      // The extra pass is a bonus: what the normal pass found is still good.
      console.error(`clipsfarm: small-face pass skipped (${(e as Error).message})`);
    }
  }
  return { dets, cuts, frames, smallFrames };
}
