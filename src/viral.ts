/**
 * "Viral" rendering: 1080x1920 with a hook header card, the whole source frame
 * (never cropped), and word-by-word animated captions.
 *
 * Text is rendered here (font -> vector paths -> PNG) rather than with ffmpeg's
 * drawtext/subtitles filters, because many ffmpeg builds (including Homebrew's)
 * ship without libfreetype/libass. This works with any ffmpeg.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import opentype from "opentype.js";
import { Resvg } from "@resvg/resvg-js";
import { exec, hasCommand, withRetry, ytdlp, type Word } from "./core.js";
import { mediaInfo } from "./tools.js";
import { configEnv } from "./env.js";
import { dropNonSpeech } from "./captions.js";
import { analyzeClip, cropFilter, focusPlan, planCrop, type CropPlan, type Focus } from "./stack.js";

export { dropNonSpeech };

export interface ViralOptions {
  /** Header hook text. Omit or "" for no header. */
  title?: string;
  /** Word-by-word captions. Default true. */
  captions?: boolean;
  /** Background behind the video: a hex colour (default "#000000") or "blur". */
  background?: string;
  /** Highlight colour for the word being spoken. Default "#FFE600". */
  accent?: string;
  /** Seconds to drop from the start of the source (e.g. a live clip's keyframe lead-in). */
  trimStart?: number;
  /**
   * "fit" (default): the whole frame centred on the canvas. "stack": the whole frame on top and a
   * close-up of the speaker below it (widescreen sources only; falls back to "fit" with a warning).
   */
  layout?: "fit" | "stack";
  /** Stack only: aim the close-up by hand and skip face detection. */
  focus?: Focus;
  /** A small chip in the top-left corner of the video frame saying where it comes from (roundups). Unset: nothing is drawn. */
  sourceLabel?: string;
  /** Output audio as AAC 48 kHz stereo, with silence when the source has none, so clips can be joined without re-encoding (roundups). */
  normalizeAudio?: boolean;
}

/** What `renderViral` did besides writing the file. */
export interface RenderOutcome {
  /** The layout that was actually used. */
  layout: "fit" | "stack";
  /** Non-fatal problems, e.g. why a requested stack layout fell back to fit. */
  warnings: string[];
}

const W = 1080;
const H = 1920;
const FPS = 30;

// ---------- text rendering ----------

const FONT_PATH =
  configEnv("CLIPSFARM_FONT") ?? fileURLToPath(new URL("../assets/fonts/Montserrat-Black.ttf", import.meta.url));
let font: opentype.Font | undefined;

function getFont(): opentype.Font {
  if (!font) {
    const b = readFileSync(FONT_PATH);
    font = opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  }
  return font;
}

/** Drops characters the font can't draw (emoji etc.) so they don't render as boxes. */
export function sanitize(text: string): string {
  const f = getFont();
  return [...text]
    .filter((c) => /\s/.test(c) || f.charToGlyph(c).index !== 0)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

const measure = (text: string, size: number) => getFont().getAdvanceWidth(text, size);

export function wrap(text: string, size: number, maxW: number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const w of text.split(" ").filter(Boolean)) {
    const next = cur ? `${cur} ${w}` : w;
    if (!cur || measure(next, size) <= maxW) cur = next;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Largest font size (stepping down) at which the text fits in maxLines. */
export function fitText(text: string, maxW: number, maxLines: number, maxSize: number, minSize: number) {
  for (let size = maxSize; size >= minSize; size -= 2) {
    const lines = wrap(text, size, maxW);
    if (lines.length <= maxLines && lines.every((l) => measure(l, size) <= maxW)) return { lines, size };
  }
  let lines = wrap(text, minSize, maxW);
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, "") + "…";
  }
  return { lines, size: minSize };
}

const pathAt = (text: string, x: number, baseline: number, size: number) =>
  getFont().getPath(text, x, baseline, size).toPathData(2);

const png = (svg: string) => new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng();

/** White rounded card with bold black text: the classic viral-clip header. */
export function renderHeader(title: string): { png: Buffer; height: number } {
  const padX = 52;
  const padY = 40;
  const { lines, size } = fitText(title, W - 80 - padX * 2, 3, 72, 44);
  const lineH = size * 1.18;
  const textW = Math.max(...lines.map((l) => measure(l, size)));
  const cardW = Math.min(W - 80, textW + padX * 2);
  const cardH = lines.length * lineH + padY * 2 - (lineH - size);
  const margin = 24; // room for the shadow
  const height = Math.ceil(cardH + margin * 2);
  const x0 = (W - cardW) / 2;
  const ascent = size * 0.78;
  const paths = lines
    .map((l, i) => `<path d="${pathAt(l, (W - measure(l, size)) / 2, margin + padY + ascent + i * lineH, size)}"/>`)
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}">
<defs><filter id="s" x="-10%" y="-10%" width="120%" height="140%"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#000" flood-opacity="0.35"/></filter></defs>
<rect x="${x0}" y="${margin}" width="${cardW}" height="${cardH}" rx="30" fill="#fff" filter="url(#s)"/>
<g fill="#111">${paths}</g></svg>`;
  return { png: png(svg), height };
}

const LABEL_SIZE = 30;
const LABEL_PAD_X = 16;
const LABEL_H = 52;
/** Distance of the source label from the corner of the video frame. */
export const LABEL_INSET = 20;

/**
 * The source chip: white text on a rounded, near-black box at 78% opacity.
 * Wider than `maxW` is cut with an ellipsis. Undefined when nothing drawable is left.
 */
export function renderSourceLabel(text: string, maxW: number): { png: Buffer; width: number; height: number } | undefined {
  let t = sanitize(text);
  if (!t) return undefined;
  const avail = Math.max(LABEL_SIZE, maxW - LABEL_PAD_X * 2);
  if (measure(t, LABEL_SIZE) > avail) {
    while (t.length > 1 && measure(t + "…", LABEL_SIZE) > avail) t = t.slice(0, -1).trimEnd();
    t += "…";
  }
  const textW = measure(t, LABEL_SIZE);
  const width = Math.ceil(textW + LABEL_PAD_X * 2);
  const baseline = (LABEL_H + LABEL_SIZE * 0.7) / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${LABEL_H}">
<rect width="${width}" height="${LABEL_H}" rx="12" fill="#0a0a0a" fill-opacity="0.78"/>
<path d="${pathAt(t, LABEL_PAD_X, baseline, LABEL_SIZE)}" fill="#fff"/></svg>`;
  return { png: png(svg), width, height: LABEL_H };
}

const CAPTION_H = 360;

/** One caption frame: the chunk's words, with word `active` highlighted. */
export function renderCaption(words: string[], active: number, accent: string): Buffer {
  const text = words.join(" ");
  const { size } = fitText(text, W - 120, 2, 84, 56);
  const space = measure(" ", size);
  // Lay words out into centred lines.
  const lines: { word: string; idx: number }[][] = [[]];
  let lineW = 0;
  words.forEach((word, idx) => {
    const w = measure(word, size);
    if (lines[lines.length - 1].length && lineW + space + w > W - 120) {
      lines.push([]);
      lineW = 0;
    }
    lineW += (lineW ? space : 0) + w;
    lines[lines.length - 1].push({ word, idx });
  });
  const lineH = size * 1.12;
  const top = (CAPTION_H - lines.length * lineH) / 2 + size * 0.8;
  let stroke = "";
  let fill = "";
  lines.forEach((line, li) => {
    const total = line.reduce((n, w, i) => n + measure(w.word, size) + (i ? space : 0), 0);
    let x = (W - total) / 2;
    for (const { word, idx } of line) {
      const d = pathAt(word, x, top + li * lineH, size);
      stroke += `<path d="${d}"/>`;
      fill += `<path d="${d}" fill="${idx === active ? accent : "#fff"}"/>`;
      x += measure(word, size) + space;
    }
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${CAPTION_H}">
<g fill="none" stroke="#000" stroke-width="${Math.round(size * 0.2)}" stroke-linejoin="round" opacity="0.92">${stroke}</g>
<g>${fill}</g></svg>`;
  return png(svg);
}

// ---------- caption timing ----------

export interface CaptionFrame {
  words: string[];
  active: number;
  start: number;
  end: number;
}

/** Groups words into short punchy chunks (≤3 words) and yields one frame per spoken word. */
export function buildCaptionFrames(words: Word[], duration: number): CaptionFrame[] {
  const clean = words
    .map((w) => ({ ...w, text: sanitize(w.text).toUpperCase() }))
    .filter((w) => w.text && w.start < duration);
  const chunks: (typeof clean)[] = [];
  for (const w of clean) {
    const cur = chunks[chunks.length - 1];
    const prev = cur?.[cur.length - 1];
    const chars = cur ? cur.reduce((n, x) => n + x.text.length + 1, 0) + w.text.length : 0;
    if (!cur || cur.length >= 3 || chars > 18 || w.start - prev!.end > 0.6 || /[.?!,]$/.test(prev!.text)) chunks.push([w]);
    else cur.push(w);
  }
  const frames: CaptionFrame[] = [];
  chunks.forEach((chunk, ci) => {
    const nextStart = chunks[ci + 1]?.[0].start ?? duration;
    const last = chunk[chunk.length - 1];
    // Hold the chunk until the next one starts, unless there's a long pause.
    const chunkEnd = Math.min(duration, nextStart - last.end < 1 ? nextStart : last.end + 0.3);
    chunk.forEach((w, i) => {
      frames.push({
        words: chunk.map((x) => x.text),
        active: i,
        start: Math.max(0, w.start),
        end: i < chunk.length - 1 ? chunk[i + 1].start : chunkEnd,
      });
    });
  });
  return frames.filter((f) => f.end - f.start > 0.02);
}

// ---------- local transcription (whisper.cpp) ----------

const newWhisperModel = path.join(os.homedir(), ".cache", "clipsfarm", "ggml-base.en.bin");
const oldWhisperModel = path.join(os.homedir(), ".cache", "clipswarm", "ggml-base.en.bin");
export const WHISPER_MODEL =
  configEnv("CLIPSFARM_WHISPER_MODEL") ?? (existsSync(newWhisperModel) || !existsSync(oldWhisperModel) ? newWhisperModel : oldWhisperModel);

async function findWhisper(): Promise<string | undefined> {
  return ["whisper-cli", "whisper-cpp"].find(hasCommand);
}

/**
 * whisper.cpp arguments for a word-level transcript. `--prompt` alone only
 * covers the first 30 seconds; with `carryPrompt` (`--carry-initial-prompt`,
 * whisper.cpp 1.8 and newer) the names are given for the whole clip.
 */
export function whisperArgs(model: string, wav: string, outBase: string, prompt?: string, carryPrompt = false): string[] {
  return [
    "-m", model, "-f", wav, "-ml", "1", "-sow", "-oj", "-of", outBase, "-np",
    ...(prompt ? ["--prompt", prompt, ...(carryPrompt ? ["--carry-initial-prompt"] : [])] : []),
  ];
}

const carrySupport = new Map<string, Promise<boolean>>();

/** Whether this whisper build knows `--carry-initial-prompt`. Checked once per binary (its `--help`) and remembered. */
export function whisperSupportsCarry(bin: string): Promise<boolean> {
  let known = carrySupport.get(bin);
  if (!known) {
    known = new Promise<boolean>((resolve) => {
      let text = "";
      const p = spawn(bin, ["--help"], { stdio: ["ignore", "pipe", "pipe"] });
      // Help goes to stderr and the exit code varies by build, so read both and ignore the code.
      p.stdout.on("data", (d) => (text += d));
      p.stderr.on("data", (d) => (text += d));
      p.on("error", () => resolve(false));
      p.on("close", () => resolve(text.includes("--carry-initial-prompt")));
    });
    carrySupport.set(bin, known);
  }
  return known;
}

/**
 * Word-level transcript of a local file with whisper.cpp, or undefined if
 * whisper isn't set up. Used for live streams and videos without captions.
 */
export async function transcribeLocal(videoPath: string, prompt?: string, signal?: AbortSignal): Promise<Word[] | undefined> {
  const bin = await findWhisper();
  if (!bin || !existsSync(WHISPER_MODEL)) return undefined;
  const tmp = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-asr-"));
  try {
    const wav = path.join(tmp, "a.wav");
    await exec("ffmpeg", ["-y", "-loglevel", "error", "-i", videoPath, "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], undefined, undefined, signal);
    const base = path.join(tmp, "out");
    // `prompt` (names from the video's metadata) nudges whisper toward the right spellings.
    await exec(bin, whisperArgs(WHISPER_MODEL, wav, base, prompt, prompt ? await whisperSupportsCarry(bin) : false), undefined, undefined, signal);
    const json = JSON.parse(await readFile(`${base}.json`, "utf8")) as {
      transcription: { offsets: { from: number; to: number }; text: string }[];
    };
    return dropNonSpeech(
      json.transcription.map((t) => ({ start: t.offsets.from / 1000, end: t.offsets.to / 1000, text: t.text.trim() })),
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Transcribes a YouTube video by downloading only its audio and running
 * whisper.cpp. A fallback for when YouTube captions are missing or
 * rate-limited (HTTP 429). Undefined if whisper isn't set up.
 */
export async function transcribeUrl(url: string): Promise<Word[] | undefined> {
  if (!(await findWhisper()) || !existsSync(WHISPER_MODEL)) return undefined;
  const tmp = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-audio-"));
  try {
    const out = path.join(tmp, "audio.m4a");
    await withRetry(() =>
      ytdlp(["--no-playlist", "--no-warnings", "--quiet", "--force-overwrites", "-f", "ba[ext=m4a]/ba", "-x", "--audio-format", "m4a", "-o", out, url]),
    );
    return await transcribeLocal(out);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- compositing ----------

let encoderArgs: Promise<string[]> | undefined;

/** Hardware H.264 on macOS when available (several times faster), libx264 elsewhere. */
export function videoEncoder(): Promise<string[]> {
  encoderArgs ??= (async () => {
    if (process.platform === "darwin") {
      const enc = await exec("ffmpeg", ["-hide_banner", "-encoders"]).catch(() => "");
      if (enc.includes("h264_videotoolbox")) return ["-c:v", "h264_videotoolbox", "-b:v", "10M", "-allow_sw", "1"];
    }
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"];
  })();
  return encoderArgs;
}

async function probe(file: string): Promise<{ width: number; height: number; duration: number; hasAudio: boolean }> {
  // No ffprobe (clipsfarm does not download it): read the same facts from `ffmpeg -i`.
  if (!hasCommand("ffprobe")) return mediaInfo(file);
  const out = JSON.parse(
    await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", file]),
  ) as { streams: { codec_type: string; width?: number; height?: number }[]; format: { duration: string } };
  const v = out.streams.find((s) => s.codec_type === "video");
  if (!v?.width || !v.height) throw new Error("Clip has no video stream.");
  return {
    width: v.width,
    height: v.height,
    duration: Number(out.format.duration),
    hasAudio: out.streams.some((s) => s.codec_type === "audio"),
  };
}

export interface Layout {
  /** Scaled video size and position. The video is never cropped. */
  fgW: number;
  fgH: number;
  videoX: number;
  videoTop: number;
  headerY: number;
  captionY: number;
}

const even = (n: number) => Math.round(n / 2) * 2;

/**
 * Places the video, header and captions for a source of any shape. The whole
 * frame is always shown: wide videos sit full-width with the header above and
 * captions below, grouped in the centre; tall videos fill the height with the
 * text over them.
 */
export function computeLayout(width: number, height: number, headerH: number, captionH: number): Layout {
  const ar = width / height;
  const fgW = ar >= W / H ? W : Math.min(W, even(H * ar));
  const fgH = ar >= W / H ? Math.min(H, even(W / ar)) : H;
  const videoX = Math.round((W - fgW) / 2);
  const gap = headerH ? 24 : 0;

  if (headerH + gap + fgH + captionH <= H - 120) {
    // Room for everything stacked: centre the group.
    const top = Math.round((H - (headerH + gap + fgH + captionH)) / 2);
    const videoTop = top + headerH + gap;
    return { fgW, fgH, videoX, videoTop, headerY: top, captionY: videoTop + fgH };
  }
  // Tall video: centre it and lay text over it where there isn't free space.
  const videoTop = Math.round((H - fgH) / 2);
  const headerY = videoTop >= headerH + 40 ? videoTop - headerH - 16 : 150;
  const captionY = H - videoTop - fgH >= captionH + 40 ? videoTop + fgH : Math.round(H * 0.62);
  return { fgW, fgH, videoX, videoTop, headerY, captionY };
}

// ---------- stack layout ----------

const STACK_TOP = 100;
const STACK_SEAM_GAP = 6;
const STACK_BOTTOM = 60;
/** Sources narrower than this (width / height) are too tall for a useful second panel. */
export const STACK_MIN_ASPECT = 1.3;
const STACK_MIN_CLOSEUP_H = 400;

export interface StackLayout {
  /** Full-frame panel: always 1080 wide, the whole source scaled. */
  fgW: number;
  fgH: number;
  videoTop: number;
  headerY: number;
  /** Close-up panel under the full frame, down to the bottom margin. */
  closeW: number;
  closeH: number;
  closeTop: number;
  /** Top of the caption strip, centred on the gap between the two panels. */
  captionY: number;
}

/**
 * Places the stacked panels: top margin, header, full frame (1080 wide), a 6 px
 * gap, then the close-up down to the bottom margin. Undefined when the source is
 * taller than about 4:3 or the close-up would be too short to be useful.
 */
export function computeStackLayout(width: number, height: number, headerH: number, captionH: number): StackLayout | undefined {
  if (width / height < STACK_MIN_ASPECT) return undefined;
  const fgH = even((W * height) / width);
  const videoTop = even(STACK_TOP + (headerH ? headerH + 24 : 0));
  const closeTop = videoTop + fgH + STACK_SEAM_GAP;
  const closeH = Math.floor((H - STACK_BOTTOM - closeTop) / 2) * 2;
  if (closeH < STACK_MIN_CLOSEUP_H) return undefined;
  const seam = videoTop + fgH + STACK_SEAM_GAP / 2;
  return { fgW: W, fgH, videoTop, headerY: STACK_TOP, closeW: W, closeH, closeTop, captionY: Math.round(seam - captionH / 2) };
}

/** Composites a plain clip into the viral 9:16 format. */
export async function renderViral(
  src: string,
  dest: string,
  words: Word[] | undefined,
  opts: ViralOptions,
  /** Runs ffmpeg; tests pass a recorder to look at the arguments. */
  run: typeof exec = exec,
): Promise<RenderOutcome> {
  const probed = await probe(src);
  const { width, height, hasAudio } = probed;
  const trim = Math.max(0, opts.trimStart ?? 0);
  const duration = probed.duration - trim;
  const title = sanitize(opts.title ?? "");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-viral-"));
  try {
    const header = title ? renderHeader(title) : undefined;
    const frames = opts.captions === false || !words?.length ? [] : buildCaptionFrames(words, duration);
    const { fgW, fgH, videoX, videoTop, headerY, captionY } = computeLayout(
      width,
      height,
      header?.height ?? 0,
      frames.length ? CAPTION_H : 0,
    );

    const warnings: string[] = [];
    let stack: { layout: StackLayout; plan: CropPlan } | undefined;
    if (opts.layout === "stack") {
      const layout = computeStackLayout(width, height, header?.height ?? 0, frames.length ? CAPTION_H : 0);
      if (!layout)
        warnings.push(
          `layout "stack" needs a widescreen video (at least about 4:3); this one is ${width}x${height}, so the normal layout was used.`,
        );
      else {
        const panelAspect = layout.closeW / layout.closeH;
        let plan: CropPlan | undefined;
        if (opts.focus) plan = focusPlan(opts.focus, duration, width, height, panelAspect);
        else {
          try {
            const found = await analyzeClip(src, trim, width, height, duration);
            plan = planCrop({ dets: found.dets, cuts: found.cuts, duration, srcW: width, srcH: height, panelAspect });
            if (!plan) warnings.push('layout "stack": no face found in this clip, so the normal layout was used. Pass focus ("left", "center", "right" or {x, y}) to aim the close-up by hand.');
          } catch (e) {
            warnings.push(`layout "stack": face detection failed (${(e as Error).message}), so the normal layout was used.`);
          }
        }
        if (plan) stack = { layout, plan };
      }
    }

    const inputs: string[] = [...(trim > 0.01 ? ["-ss", trim.toFixed(3)] : []), "-i", src];
    const filters: string[] = [];
    if (stack) {
      const { layout: sl, plan } = stack;
      const closeUp = `${cropFilter(plan)},scale=${sl.closeW}:${sl.closeH}:flags=lanczos,setsar=1[close]`;
      if (opts.background === "blur") {
        filters.push(
          `[0:v]fps=${FPS},split=3[a][b][c]`,
          `[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=12,scale=${W}:${H},eq=brightness=-0.2[bg]`,
          `[b]scale=${sl.fgW}:${sl.fgH}[fg]`,
          `[bg][fg]overlay=0:${sl.videoTop}[base]`,
          `[c]${closeUp}`,
          `[base][close]overlay=0:${sl.closeTop},setsar=1[v0]`,
        );
      } else {
        const color = /^#?[0-9a-f]{6}$/i.test(opts.background ?? "") ? opts.background!.replace("#", "") : "000000";
        filters.push(
          `[0:v]fps=${FPS},split=2[a][c]`,
          `[a]scale=${sl.fgW}:${sl.fgH},setsar=1,pad=${W}:${H}:0:${sl.videoTop}:color=0x${color}[base]`,
          `[c]${closeUp}`,
          `[base][close]overlay=0:${sl.closeTop},setsar=1[v0]`,
        );
      }
    } else if (opts.background === "blur") {
      filters.push(
        `[0:v]fps=${FPS},split=2[a][b]`,
        `[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=12,scale=${W}:${H},eq=brightness=-0.2[bg]`,
        `[b]scale=${fgW}:${fgH}[fg]`,
        `[bg][fg]overlay=${videoX}:${videoTop},setsar=1[v0]`,
      );
    } else {
      const color = /^#?[0-9a-f]{6}$/i.test(opts.background ?? "") ? opts.background!.replace("#", "") : "000000";
      filters.push(`[0:v]fps=${FPS},scale=${fgW}:${fgH},setsar=1,pad=${W}:${H}:${videoX}:${videoTop}:color=0x${color}[v0]`);
    }
    let last = "v0";
    let n = 1;

    if (header) {
      await writeFile(path.join(tmp, "header.png"), header.png);
      inputs.push("-loop", "1", "-i", path.join(tmp, "header.png"));
      filters.push(`[${last}][${n}:v]overlay=0:${stack ? stack.layout.headerY : headerY}:shortest=1[v${n}]`);
      last = `v${n++}`;
    }

    // Roundups: where this part of the video comes from, inset in the corner of the video frame.
    const chip = opts.sourceLabel ? renderSourceLabel(opts.sourceLabel, Math.round((stack ? stack.layout.fgW : fgW) * 0.6)) : undefined;
    if (chip) {
      await writeFile(path.join(tmp, "source.png"), chip.png);
      inputs.push("-loop", "1", "-i", path.join(tmp, "source.png"));
      filters.push(`[${last}][${n}:v]overlay=${(stack ? 0 : videoX) + LABEL_INSET}:${(stack ? stack.layout.videoTop : videoTop) + LABEL_INSET}:shortest=1[v${n}]`);
      last = `v${n++}`;
    }

    if (frames.length) {
      await writeFile(path.join(tmp, "blank.png"), png(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${CAPTION_H}"/>`));
      const accent = opts.accent ?? "#FFE600";
      const list = ["ffconcat version 1.0"];
      let t = 0;
      for (const [i, f] of frames.entries()) {
        if (f.start - t > 0.02) list.push("file blank.png", `duration ${(f.start - t).toFixed(3)}`);
        const name = `c${i}.png`;
        await writeFile(path.join(tmp, name), renderCaption(f.words, f.active, accent));
        list.push(`file ${name}`, `duration ${(f.end - Math.max(f.start, t)).toFixed(3)}`);
        t = f.end;
      }
      list.push("file blank.png", `duration ${Math.max(0.1, duration - t).toFixed(3)}`, "file blank.png");
      await writeFile(path.join(tmp, "captions.txt"), list.join("\n"));
      inputs.push("-f", "concat", "-safe", "0", "-i", path.join(tmp, "captions.txt"));
      filters.push(`[${n}:v]format=rgba[cap]`, `[${last}][cap]overlay=0:${stack ? stack.layout.captionY : captionY}:eof_action=pass[v${n}]`);
      last = `v${n++}`;
    }

    filters.push(`[${last}]format=yuv420p[out]`);
    // Normalised audio: AAC 48 kHz stereo always, silence when the source has none.
    let audio = hasAudio ? ["-map", "0:a:0", "-c:a", "aac", "-b:a", "160k"] : [];
    if (opts.normalizeAudio) {
      if (hasAudio) audio.push("-af", "apad", "-ar", "48000", "-ac", "2"); // padded so the audio never ends before the video
      else {
        inputs.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo");
        audio = ["-map", `${n}:a`, "-c:a", "aac", "-b:a", "160k"];
      }
    }
    await run("ffmpeg", [
      "-y", "-loglevel", "error",
      ...inputs,
      "-filter_complex", filters.join(";"),
      "-map", "[out]", ...audio,
      ...(await videoEncoder()),
      "-t", duration.toFixed(3),
      "-movflags", "+faststart",
      // Write to a temp name so a half-rendered file never appears at `dest`.
      `${dest}.part.mp4`,
    ]);
    await rename(`${dest}.part.mp4`, dest);
    return { layout: stack ? "stack" : "fit", warnings };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
