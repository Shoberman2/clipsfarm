import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, rename, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { renderViral, transcribeLocal, WHISPER_MODEL } from "./viral.js";
import { buildVocabulary, cleanCaptionWords, vocabularyPrompt, type CaptionFix } from "./captions.js";
import { makePreview } from "./preview.js";
import { configEnv } from "./env.js";
import { withOutput, type OutputRequest } from "./output.js";
import { ffmpegLocation, hasTool, healYtdlp, isToolName, resolveTool } from "./tools.js";
import { parseFocus, type Focus } from "./stack.js";

export interface ClipJob {
  url: string;
  start: string | number;
  end: string | number;
  /** Used for the output filename. Defaults to `<videoId>_<start>-<end>`. When a different clip already has that name, `_2`, `_3`… is added. */
  label?: string;
  /** 9:16 (1080x1920) for Shorts / Reels / TikTok: the whole frame on black, never cropped. */
  vertical?: boolean;
  /** Max video height to download. Default 1080. */
  maxHeight?: number;
  /**
   * Live streams only: re-encode for frame-accurate cuts. By default live clips
   * are stream-copied (fast) and start on the previous keyframe, up to ~5s early.
   */
  precise?: boolean;
  /**
   * "viral": 1080x1920 with a hook header, the video on a blurred backdrop and
   * word-by-word captions. "plain" (default): the clip as-is.
   */
  style?: "plain" | "viral";
  /** Viral only: header hook text. Defaults to the video title; "" for none. */
  title?: string;
  /** Viral only: animated captions. Default true. */
  captions?: boolean;
  /** Viral only: background behind the video, a hex colour (default "#000000") or "blur". */
  background?: string;
  /** Viral only: highlight colour for the spoken word. Default "#FFE600". */
  accent?: string;
  /**
   * Post description to paste when uploading. Saved next to the clip as
   * `<name>.txt`, followed by a credit line to the source video that
   * clipsfarm builds from the video's metadata.
   */
  description?: string;
  /**
   * Viral only: spelling fixes for the burned-in captions, e.g. {from: "open ai", to: "OpenAI"}.
   * Case-insensitive whole words; `from` may span several words. They win over `autoFix`.
   */
  corrections?: { from: string; to: string }[];
  /** Viral only: automatically fix names the captions misheard, using the video's title, channel and description. Default true. */
  autoFix?: boolean;
  /**
   * Viral only: "fit" (default) shows the whole frame centred. "stack" shows the whole frame on top
   * and a close-up of the speaker below it; widescreen videos only, otherwise "fit" is used with a warning.
   */
  layout?: "fit" | "stack";
  /** Viral + stack only: aim the close-up by hand and skip face detection: "left" | "center" | "right" or {x, y} as fractions 0..1 of the frame. */
  focus?: Focus;
  /** Write a small `<name>.jpg` strip of 4 frames next to the clip for a quick visual check. Default true. */
  preview?: boolean;
}

export interface ClipResult {
  ok: boolean;
  job: ClipJob;
  path?: string;
  durationSec?: number;
  bytes?: number;
  error?: string;
  elapsedMs: number;
  /** Set for clips cut from a live stream: wall-clock time the clip covers. */
  live?: { from?: string; to?: string };
  /** Where the clip starts in the source video, in seconds (VODs). */
  sourceStart?: number;
  /** Live stream-copy clips: seconds of extra footage before the requested start (keyframe snap). */
  leadIn?: number;
  videoTitle?: string;
  videoId?: string;
  videoChannel?: string;
  /** The `.txt` file holding the post description and source credit, when the job had a description. */
  descriptionPath?: string;
  /** A JPEG strip of 4 frames from the clip, for a quick look at the header and captions. */
  previewPath?: string;
  /** Viral: caption words that were rewritten (automatic name fixes and explicit corrections). Re-render with `autoFix: false` or your own `corrections` to veto one. */
  captionFixes?: { from: string; to: string; count: number; auto: boolean }[];
  /** Non-fatal issues, e.g. captions skipped. */
  warnings?: string[];
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  /** Word-level timings: exact for YouTube auto-captions, interpolated for manual ones. */
  words?: Word[];
}

export interface Word {
  start: number;
  end: number;
  text: string;
}

export interface VideoInfo {
  id: string;
  title: string;
  channel?: string;
  /** null for live streams. */
  durationSec: number | null;
  /** "is_live" | "was_live" | "is_upcoming" | "not_live" | "post_live" */
  liveStatus?: string;
  chapters: { title: string; start: number; end: number }[];
}

function numericEnv(name: string, fallback: number, valid: (value: number) => boolean, expected: string): number {
  const legacyName = name.startsWith("CLIPSFARM_") ? name.replace(/^CLIPSFARM_/, "CLIPSWARM_") : undefined;
  const actualName = process.env[name] === undefined && legacyName && process.env[legacyName] !== undefined ? legacyName : name;
  const raw = configEnv(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!valid(value)) throw new Error(`${actualName} must be ${expected}; got ${JSON.stringify(raw)}.`);
  return value;
}

const MAX_CLIP_SEC = numericEnv("CLIPSFARM_MAX_CLIP_SEC", 600, (n) => Number.isFinite(n) && n > 0, "a finite number greater than 0");

// ---------- time helpers ----------

/** Accepts 83, "83", "1:23", "01:01:23.5", and negatives like "-1:30". Returns seconds. */
export function parseTime(t: string | number): number {
  if (typeof t === "number") return t;
  t = t.trim();
  if (t.startsWith("-")) return -parseTime(t.slice(1));
  const parts = t.split(":").map(Number);
  if (!t || parts.some((p) => Number.isNaN(p))) throw new Error(`Invalid timestamp: "${t}"`);
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

export function formatTime(sec: number): string {
  sec = Math.round(sec * 100) / 100;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const rem = Math.round((sec % 60) * 100) / 100;
  const s = (rem < 10 ? "0" : "") + (Number.isInteger(rem) ? rem : rem.toFixed(2));
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// ---------- concurrency ----------

/**
 * Process-wide limiter. Every agent/tool call shares it, so ten agents each
 * asking for ten clips can't launch a hundred yt-dlp processes at once.
 */
class Semaphore {
  private queue: { grant: () => void }[] = [];
  private active = 0;
  constructor(private readonly max: number) {}
  /**
   * Runs `fn` when a slot is free. A caller whose `signal` aborts while it still waits is taken out of the
   * queue and rejects with an AbortError without ever holding a slot; once `fn` runs the signal is its own business.
   */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw abortError();
    if (this.active < this.max) this.active++;
    // A releasing job hands its slot straight to us, so `active` never overshoots.
    else
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          grant: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          const i = this.queue.indexOf(waiter);
          if (i < 0) return; // already handed a slot: run() checks the signal when it resumes
          this.queue.splice(i, 1);
          reject(abortError());
        };
        this.queue.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    try {
      // A slot handed over in the same turn as the abort: the caller is cancelled, so fn never runs and the slot moves on.
      if (signal?.aborted) throw abortError();
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next.grant();
      else this.active--;
    }
  }
}

const abortError = () => Object.assign(new Error("The operation was cancelled"), { name: "AbortError" });

export const limiter = new Semaphore(
  numericEnv(
    "CLIPSFARM_CONCURRENCY",
    Math.max(2, Math.min(6, os.cpus().length)),
    (n) => Number.isInteger(n) && n > 0,
    "a positive integer",
  ),
);

// ---------- process helpers ----------

/**
 * Finds an executable on PATH without shelling out to `which` (absent on
 * Windows). Honours PATHEXT, so `claude` finds npm's `claude.cmd` shim.
 */
export function resolveCommand(bin: string): string | undefined {
  const exts = process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean))
    for (const ext of exts) {
      const f = path.join(dir, bin + ext);
      if (existsSync(f) && statSync(f).isFile()) return f;
    }
  return undefined;
}

/** yt-dlp, ffmpeg and ffprobe also count when clipsfarm keeps its own copy (see tools.ts). */
export const hasCommand = (bin: string) => (isToolName(bin) ? hasTool(bin) : resolveCommand(bin) !== undefined);

/** After the time limit a process gets SIGTERM; if it has not closed this long later it gets SIGKILL. */
const KILL_GRACE_MS = 5000;

/**
 * Stops a child. On Windows `taskkill /T /F` ends the child and everything it started (npm's `.cmd` shims run
 * through a shell, and killing only the shell leaves the real program running). Everywhere else it is `p.kill(signal)`.
 */
export function killTree(p: ChildProcess, signal?: NodeJS.Signals): void {
  // A child that never started has no pid, and `kill()` on it can signal this very process: nothing to stop.
  if (p.pid === undefined) return;
  if (process.platform === "win32") {
    try {
      const k = spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      // taskkill could not be started, or ran and failed (a setup that denies the tree kill): end at least the child itself.
      k.on("error", () => p.kill());
      k.on("exit", (code) => {
        if (code !== 0) p.kill();
      });
      return;
    } catch {
      /* fall back to killing the child itself */
    }
    p.kill();
  } else p.kill(signal);
}

/** Programs `exec` has started that are still running. */
const running = new Set<ChildProcess>();
let ownGroups = false;
/** Set by `killChildren`: this process is about to end, so `exec` starts nothing more (a retry, say). */
let quitting = false;
/** How long `killChildren` lets programs end by themselves before it kills them. */
const QUIT_GRACE_MS = 1500;

/**
 * From now on a Ctrl+C in the terminal reaches clipsfarm alone. By default the terminal also sends it to every program
 * clipsfarm started, which would end a render that is meant to finish. Whoever calls this must stop those programs with
 * `killChildren` when it quits early, and call this before it starts any. Does nothing on Windows, where such a program
 * would open a window of its own.
 */
export function shieldChildren(): void {
  ownGroups = process.platform !== "win32";
}

/**
 * For a process about to end: stops every program `exec` is running and, after `shieldChildren` or on Windows, what those
 * started themselves (yt-dlp runs ffmpeg). SIGTERM first, then SIGKILL for whatever is still there a moment later.
 */
export async function killChildren(): Promise<void> {
  quitting = true;
  /** Sends the signal (0 only asks) and says whether anything was left to get it. */
  const send = (p: ChildProcess, signal: NodeJS.Signals | 0): boolean => {
    if (ownGroups) {
      try {
        return process.kill(-p.pid!, signal);
      } catch {
        return false;
      }
    }
    if (p.exitCode !== null || p.signalCode !== null) return false;
    if (signal) killTree(p, signal);
    return true;
  };
  const left = [...running].filter((p) => send(p, "SIGTERM"));
  const until = Date.now() + QUIT_GRACE_MS;
  while (Date.now() < until && left.some((p) => send(p, 0))) await new Promise((r) => setTimeout(r, 25));
  for (const p of left) send(p, "SIGKILL");
}

/**
 * Ends the process once everything printed has been handed over: `process.exit()` alone drops what a pipe has not taken
 * yet. A reader that keeps the pipe open and takes nothing is waited for at most `limitMs`.
 */
export async function exitWhenPrinted(code?: number, limitMs = 5000): Promise<never> {
  const printed = [process.stdout, process.stderr].map(
    (s) =>
      new Promise<void>((resolve) => {
        s.on("error", () => resolve()); // the reader is gone
        s.write("", () => resolve());
      }),
  );
  await Promise.race([Promise.all(printed), new Promise((r) => setTimeout(r, limitMs))]);
  process.exit(code);
}

/**
 * Settles as `work` does, except that when `signal` aborts (or already has) while `mayAbandon()` is true it rejects
 * at once with `makeError()` and leaves `work` running (its later outcome is ignored). When `mayAbandon()` is false
 * at the abort it keeps waiting for `work`. This is for waits that are shared with other callers and have no child
 * process of this caller's own, so an abort cannot end them but must not keep the caller, or its queue slot, waiting.
 */
export function abandonOnAbort<T>(work: Promise<T>, signal: AbortSignal | undefined, mayAbandon: () => boolean, makeError: () => Error): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (!mayAbandon()) return;
      signal.removeEventListener("abort", onAbort);
      reject(makeError());
    };
    // Both outcomes are handled here, so work that fails after it was abandoned is not an unhandled rejection.
    work.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort);
  });
}

/**
 * Runs a program and returns its stdout. A `timeoutMs`, or an abort of `signal`, stops it: SIGTERM, then SIGKILL after
 * `killGraceMs`, and the call rejects (`timedOut` or `aborted` is set on the error) once the child itself has exited.
 * An already-aborted signal never spawns.
 */
export async function exec(
  cmd: string,
  args: string[],
  timeoutMs?: number,
  killGraceMs = KILL_GRACE_MS,
  signal?: AbortSignal,
): Promise<string> {
  const cancelled = () => Object.assign(new Error(`${cmd} was cancelled`), { aborted: true });
  if (signal?.aborted) throw cancelled();
  // yt-dlp, ffmpeg and ffprobe run from the managed copy or the PATH copy, whichever tools.ts picks.
  const bin = isToolName(cmd) ? await abandonOnAbort(resolveTool(cmd), signal, () => true, cancelled) : cmd;
  if (signal?.aborted || quitting) throw cancelled();
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], detached: ownGroups });
    if (p.pid !== undefined) running.add(p);
    let out = "";
    let err = "";
    let exited = false;
    /** Set once we stop the child on purpose (time limit or abort); the call then rejects with this. */
    let stopping: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    // After the child has exited, settle at once: `close` also waits for every process that inherited its pipes
    // (yt-dlp starts ffmpeg), so one of those could keep the call, and its queue slot, open.
    const settleStopped = () => {
      cleanup();
      p.stdout.destroy();
      p.stderr.destroy();
      reject(stopping);
    };
    // A process that ignores SIGTERM is killed for good after a grace period, so it cannot hold its queue slot.
    const stop = (why: Error) => {
      if (stopping) return;
      stopping = why;
      clearTimeout(timer);
      if (exited) return settleStopped();
      if (p.pid === undefined) return; // the spawn failed: the pending `error` event settles the call, and there is nothing to kill
      killTree(p);
      killTimer = setTimeout(() => killTree(p, "SIGKILL"), killGraceMs);
      killTimer.unref();
    };
    const timer = timeoutMs
      ? setTimeout(() => stop(Object.assign(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`), { timedOut: true })), timeoutMs)
      : undefined;
    const onAbort = () => stop(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => {
      cleanup();
      reject(new Error(`Failed to run ${cmd}: ${e.message}. Is it installed and on PATH?`));
    });
    p.on("exit", () => {
      exited = true;
      running.delete(p);
      if (stopping) settleStopped();
    });
    p.on("close", (code) => {
      exited = true;
      cleanup();
      if (stopping) return reject(stopping);
      if (code === 0) return resolve(out);
      // The full stderr rides along so ytdlp() can tell YouTube breakage from other failures.
      reject(Object.assign(new Error(`${cmd} exited ${code}: ${err.trim().split("\n").slice(-3).join(" | ")}`), { stderr: err }));
    });
  });
}

const RETRIES = numericEnv("CLIPSFARM_RETRIES", 3, (n) => Number.isInteger(n) && n >= 0, "a non-negative integer");

/**
 * YouTube intermittently 403s individual stream requests; a fresh attempt usually succeeds.
 * Once `signal` has aborted there is no further attempt and no back-off wait: the last error is thrown.
 */
export async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= RETRIES || signal?.aborted) throw e;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, 1000 * 2 ** attempt + Math.random() * 500);
        signal?.addEventListener("abort", done);
      });
      if (signal?.aborted) throw e;
    }
  }
}

let jsRuntimeArgs: Promise<string[]> | undefined;

/**
 * yt-dlp needs a JavaScript runtime to download from YouTube and only enables
 * Deno by default. Node is always present when clipsfarm runs, so offer it.
 */
export function ytdlp(args: string[], timeoutMs?: number, signal?: AbortSignal): Promise<string> {
  // YouTube breaks old yt-dlp versions regularly. healYtdlp updates the managed copy and retries once.
  let children = 0; // this call's yt-dlp processes that are running: exec kills them on abort, and the call waits for that
  const healed = healYtdlp(
    () => {
      jsRuntimeArgs ??= exec("yt-dlp", ["--help"]).then(
        (help) => (help.includes("--js-runtimes") ? ["--js-runtimes", `node:${process.execPath}`] : []),
        () => [],
      );
      return jsRuntimeArgs.then(async (extra) => {
        // yt-dlp finds ffmpeg only on PATH: point it at clipsfarm's managed copy when that is the one in use.
        const ff = await ffmpegLocation(!args.includes("-J") && !args.includes("--flat-playlist"));
        children++;
        try {
          return await exec("yt-dlp", [...extra, ...(ff ? ["--ffmpeg-location", ff] : []), ...args], timeoutMs, undefined, signal);
        } finally {
          children--;
        }
      });
    },
    () => (jsRuntimeArgs = undefined), // a different yt-dlp may support different flags
  );
  // The repair and the setup waits are shared and have no child of this call: an abort leaves them at once. The
  // abandoned repair may retry the closure later, and exec then sees the aborted signal and never spawns.
  return abandonOnAbort(healed, signal, () => children === 0, () => Object.assign(new Error("yt-dlp was cancelled"), { aborted: true }));
}

// ---------- video info + transcript ----------

export interface RawInfo {
  id: string;
  /** Upload time, unix seconds. */
  timestamp?: number | null;
  release_timestamp?: number | null;
  view_count?: number | null;
  /** YouTube's "Most replayed" curve: ~100 buckets with a 0..1 value. */
  heatmap?: { start_time: number; end_time: number; value: number }[] | null;
  title: string;
  channel?: string;
  uploader?: string;
  duration: number | null;
  is_live?: boolean;
  /** True for a finished live stream (its chat replay may exist). */
  was_live?: boolean;
  live_status?: string;
  formats?: RawFormat[];
  chapters?: { title: string; start_time: number; end_time: number }[] | null;
  subtitles?: Record<string, { ext: string; url: string }[]>;
  automatic_captions?: Record<string, { ext: string; url: string }[]>;
  description?: string | null;
  tags?: string[] | null;
}

interface RawFormat {
  format_id: string;
  url: string;
  protocol?: string;
  vcodec?: string;
  acodec?: string;
  height?: number | null;
  tbr?: number | null;
}

// Many agents often work on the same video; fetch its metadata once.
// Live streams move (and their stream URLs expire), so those entries go stale fast.
const infoCache = new Map<string, { at: number; p: Promise<RawInfo> }>();
const LIVE_INFO_TTL_MS = 20_000;

/** `signal` ends the lookup this call starts, not one that is already under way for another caller. */
export async function getRawInfo(url: string, signal?: AbortSignal): Promise<RawInfo> {
  const hit = infoCache.get(url);
  if (hit) {
    const info = await hit.p;
    if (!info.is_live || Date.now() - hit.at < LIVE_INFO_TTL_MS) return info;
  }
  const p = limiter
    .run(() => withRetry(() => ytdlp(["-J", "--no-playlist", "--no-warnings", url], undefined, signal), signal), signal)
    .then((s) => JSON.parse(s) as RawInfo);
  p.catch(() => infoCache.delete(url));
  infoCache.set(url, { at: Date.now(), p });
  return p;
}

/** Drops the cached metadata for a URL so the next getRawInfo asks YouTube again (expired live stream URLs). */
export function forgetRawInfo(url: string): void {
  infoCache.delete(url);
}

/** Stores metadata read elsewhere as the cached metadata for a URL, as if getRawInfo had just fetched it. */
export function primeRawInfo(url: string, info: RawInfo): void {
  infoCache.set(url, { at: Date.now(), p: Promise.resolve(info) });
}

/** Metadata already fetched for this URL, whatever its age. Never touches the network. */
function cachedRawInfo(url: string): Promise<RawInfo | undefined> {
  return (infoCache.get(url)?.p ?? Promise.resolve(undefined)).catch(() => undefined);
}

export async function getVideoInfo(url: string): Promise<VideoInfo> {
  const r = await getRawInfo(url);
  return {
    id: r.id,
    title: r.title,
    channel: r.channel ?? r.uploader,
    durationSec: r.is_live ? null : r.duration,
    liveStatus: r.live_status,
    chapters: (r.chapters ?? []).map((c) => ({ title: c.title, start: c.start_time, end: c.end_time })),
  };
}

const transcriptCache = new Map<string, Promise<TranscriptSegment[]>>();

/**
 * Timestamped transcript from YouTube captions. `prefer: "manual"` (default)
 * favours human captions for accurate text; `"auto"` favours auto-captions,
 * which carry exact per-word timing (what animated captions need).
 */
export function getTranscript(url: string, lang = "en", prefer: "manual" | "auto" = "manual"): Promise<TranscriptSegment[]> {
  const key = `${url}::${lang}::${prefer}`;
  let p = transcriptCache.get(key);
  if (!p) {
    p = fetchTranscript(url, lang, prefer);
    p.catch(() => transcriptCache.delete(key));
    transcriptCache.set(key, p);
  }
  return p;
}

/** Words spoken between `from` and `to` (seconds), re-based so `from` is 0. */
export async function getWords(url: string, from: number, to: number, lang = "en"): Promise<Word[]> {
  const segs = await getTranscript(url, lang, "auto");
  const words: Word[] = [];
  for (const seg of segs)
    for (const w of seg.words ?? [])
      if (w.end > from && w.start < to)
        words.push({ start: Math.max(0, w.start - from), end: Math.min(to, w.end) - from, text: w.text });
  return words;
}

async function fetchTranscript(url: string, lang: string, prefer: "manual" | "auto"): Promise<TranscriptSegment[]> {
  const info = await getRawInfo(url);
  const pick = (tracks?: Record<string, { ext: string; url: string }[]>) => {
    if (!tracks) return undefined;
    const key =
      Object.keys(tracks).find((k) => k === lang) ??
      Object.keys(tracks).find((k) => k.startsWith(`${lang}-`) && !k.includes("-orig")) ??
      Object.keys(tracks).find((k) => k.startsWith(lang));
    return key ? tracks[key].find((t) => t.ext === "json3") : undefined;
  };
  const track =
    prefer === "manual"
      ? pick(info.subtitles) ?? pick(info.automatic_captions)
      : pick(info.automatic_captions) ?? pick(info.subtitles);
  if (!track)
    throw new Error(
      info.is_live
        ? "Transcripts aren't available while a stream is live. Clip by time instead (e.g. start: -120, end: \"now\")."
        : `No "${lang}" captions available for this video.`,
    );

  const res = await withRetry(async () => {
    const r = await fetch(track.url);
    if (!r.ok) throw new Error(`Caption download failed: HTTP ${r.status}${r.status === 429 ? " (YouTube is rate-limiting caption requests)" : ""}`);
    return r;
  });
  const data = (await res.json()) as {
    events?: { tStartMs?: number; dDurationMs?: number; segs?: { utf8: string; tOffsetMs?: number }[] }[];
  };
  return parseJson3(data.events ?? []);
}

export function parseJson3(
  events: { tStartMs?: number; dDurationMs?: number; segs?: { utf8: string; tOffsetMs?: number }[] }[],
): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  for (const e of events) {
    if (!e.segs || e.tStartMs === undefined) continue;
    const text = e.segs.map((s) => s.utf8).join("").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const start = e.tStartMs / 1000;
    const end = start + (e.dDurationMs ?? 0) / 1000;

    let words: Word[];
    if (e.segs.length > 1 || e.segs[0].tOffsetMs !== undefined) {
      // Auto-captions: one seg per word, each with its own offset.
      words = e.segs
        .map((s) => ({ start: start + (s.tOffsetMs ?? 0) / 1000, text: s.utf8.trim() }))
        .filter((w) => w.text)
        .map((w, i, arr) => ({ ...w, end: arr[i + 1]?.start ?? end }));
    } else {
      // Manual captions: spread the line's words across its duration, weighted by length.
      const parts = text.split(" ");
      const total = parts.reduce((n, w) => n + w.length + 1, 0);
      let t = start;
      words = parts.map((w) => {
        const d = ((w.length + 1) / total) * (end - start);
        const word = { start: t, end: t + d, text: w };
        t += d;
        return word;
      });
    }
    segments.push({ start, end, text, words });
  }
  // Auto-caption events overlap (each line stays up until the next one ends); clamp word ends.
  const all = segments.flatMap((s) => s.words ?? []);
  for (let i = 0; i < all.length - 1; i++) all[i].end = Math.min(all[i].end, all[i + 1].start);
  return segments;
}

/** Case-insensitive search; returns matching segments with surrounding context. */
export async function searchTranscript(
  url: string,
  query: string,
  opts: { lang?: string; contextSec?: number; limit?: number } = {},
): Promise<{ start: number; end: number; timestamp: string; text: string }[]> {
  const segs = await getTranscript(url, opts.lang);
  const ctx = opts.contextSec ?? 15;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits: { start: number; end: number; timestamp: string; text: string }[] = [];
  for (const s of segs) {
    const t = s.text.toLowerCase();
    if (!terms.every((term) => t.includes(term))) continue;
    // Skip hits already covered by the previous hit's window.
    if (hits.length && s.start < hits[hits.length - 1].end) continue;
    const start = Math.max(0, s.start - ctx);
    const end = s.end + ctx;
    const text = segs.filter((x) => x.end > start && x.start < end).map((x) => x.text).join(" ");
    hits.push({ start, end, timestamp: formatTime(s.start), text });
    if (hits.length >= (opts.limit ?? 20)) break;
  }
  return hits;
}

// ---------- clipping ----------

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "clip";
}

function isAbsolute(t: string | number): boolean {
  return typeof t === "string" && (/^now$/i.test(t.trim()) || /^\d{4}-\d{2}-\d{2}T/.test(t.trim()));
}

export function checkLength(start: number, end: number, job: ClipJob) {
  if (!(end > start)) throw new Error(`end (${job.end}) must be after start (${job.start})`);
  if (end - start > MAX_CLIP_SEC)
    throw new Error(`Clip is ${Math.round(end - start)}s; max is ${MAX_CLIP_SEC}s (set CLIPSFARM_MAX_CLIP_SEC to raise; CLIPSWARM_MAX_CLIP_SEC is still accepted).`);
}

/**
 * Cuts one clip. VODs download only the requested section (yt-dlp
 * --download-sections), so a 30-second clip from a 3-hour stream doesn't
 * pull the whole video. Live streams are cut from YouTube's DVR window.
 * Jobs of one batch pass the same `taken` set, so no two of them share a file.
 */
export async function createClip(job: ClipJob, outDir: string, taken?: Set<string>): Promise<ClipResult> {
  // One bad job never sinks a batch: a job that is not even shaped like one is a failed result, not a throw.
  if (typeof job !== "object" || job === null || typeof job.url !== "string") {
    const shaped = typeof job === "object" && job !== null ? job : ({ start: 0, end: 0 } as ClipJob);
    return { ok: false, job: { ...shaped, url: typeof shaped.url === "string" ? shaped.url : "" }, error: "A clip job must be an object with a string \"url\", plus \"start\" and \"end\".", elapsedMs: 0 };
  }
  const t0 = Date.now();
  try {
    const badField = wrongTypedField(job);
    if (badField) return { ok: false, job, error: badField, elapsedMs: 0 };
    return await createClipChecked(job, outDir, taken);
  } catch (e) {
    // Safety net: whatever goes wrong inside, a job's outcome is a result, never a rejection.
    return { ok: false, job, error: e instanceof Error ? e.message : String(e), elapsedMs: Date.now() - t0 };
  }
}

/** The error text for the first field of a job that has the wrong type, if any. Which values are allowed is checked elsewhere. */
function wrongTypedField(job: ClipJob): string | undefined {
  const j = job as unknown as Record<string, unknown>;
  for (const k of ["start", "end"]) {
    if (typeof j[k] !== "string" && typeof j[k] !== "number") return `A clip job's "${k}" must be a string or a number.`;
  }
  for (const k of ["label", "title", "description", "accent", "background", "layout", "style"]) {
    if (j[k] !== undefined && typeof j[k] !== "string") return `A clip job's "${k}" must be a string.`;
  }
  if (j.corrections !== undefined && !Array.isArray(j.corrections)) return `A clip job's "corrections" must be an array.`;
  return undefined;
}

async function createClipChecked(job: ClipJob, outDir: string, taken?: Set<string>): Promise<ClipResult> {
  let r = await cutClip(job, outDir, taken);
  if (!r.ok) return r;
  if (job.description?.trim()) {
    const txt = r.path!.replace(/\.mp4$/, "") + ".txt";
    try {
      await writeFile(txt, descriptionText(job.description, r));
      r = { ...r, descriptionPath: txt };
    } catch (e) {
      r = { ...r, warnings: [...(r.warnings ?? []), `Couldn't save the description: ${(e as Error).message}`] };
    }
  }
  if (job.preview === false) return r;
  try {
    return { ...r, previewPath: await makePreview(r.path!, r.durationSec) };
  } catch (e) {
    return { ...r, warnings: [...(r.warnings ?? []), `Couldn't make the preview image: ${(e as Error).message}`] };
  }
}

/**
 * The post description plus a credit line to the source. The credit comes
 * from the video's metadata, never from the model, so it's always accurate.
 */
export function descriptionText(description: string, r: Pick<ClipResult, "job" | "videoTitle" | "videoId" | "videoChannel" | "sourceStart" | "live">): string {
  return `${description.trim()}\n\n${creditLine(r)}\n`;
}

/** `Source: "<video title>" by <channel> <link>`, the credit line `descriptionText` ends with. */
export function creditLine(r: Pick<ClipResult, "job" | "videoTitle" | "videoId" | "videoChannel" | "sourceStart" | "live">): string {
  const link = r.videoId
    ? `https://www.youtube.com/watch?v=${r.videoId}${!r.live && r.sourceStart !== undefined ? `&t=${Math.floor(r.sourceStart)}s` : ""}`
    : r.job.url;
  const title = r.videoTitle ? `"${r.videoTitle.replace(/\s+/g, " ").trim()}"` : "the original video";
  return `Source: ${title}${r.videoChannel ? ` by ${r.videoChannel}` : ""} ${link}`;
}

async function cutClip(job: ClipJob, outDir: string, taken?: Set<string>): Promise<ClipResult> {
  if (job.style === "viral") return createViralClip(job, outDir, { taken });
  const t0 = Date.now();
  try {
    // Catch obviously bad ranges before touching the network.
    if (!isAbsolute(job.start) && !isAbsolute(job.end)) {
      const a = parseTime(job.start);
      const b = parseTime(job.end);
      if ((a >= 0 && b >= 0) || (a < 0 && b <= 0)) checkLength(a, b, job);
    }

    await mkdir(outDir, { recursive: true });
    const info = await getRawInfo(job.url);
    if (info.live_status === "is_upcoming") throw new Error("This stream hasn't started yet.");
    if (info.is_live) return await createLiveClip(job, info, outDir, t0, taken);

    if (isAbsolute(job.start) || isAbsolute(job.end))
      throw new Error('"now" and ISO timestamps only apply to live streams; use offsets like "1:23".');
    // Negative times count back from the end of the video.
    const rel = (t: number) => (t < 0 ? (info.duration ?? 0) + t : t);
    const start = rel(parseTime(job.start));
    const end = rel(parseTime(job.end));
    checkLength(start, end, job);

    const moment = { sourceStart: start, durationSec: end - start };
    const output = plainOutput(job, info, outDir, `${formatTime(start)}-${formatTime(end)}`, moment, taken);
    const h = job.maxHeight ?? 1080;

    const finalPath = await withOutput(output, (finalPath) => limiter.run(async () => {
      const raw = job.vertical ? finalPath.replace(/\.mp4$/, ".src.mp4") : finalPath;
      await withRetry(() => ytdlp([
        "--no-playlist",
        "--no-warnings",
        "--quiet",
        "--force-overwrites",
        "-f",
        `bv*[height<=${h}][ext=mp4]+ba[ext=m4a]/b[height<=${h}][ext=mp4]/bv*[height<=${h}]+ba/b`,
        "--download-sections",
        `*${start}-${end}`,
        "--force-keyframes-at-cuts",
        "--merge-output-format",
        "mp4",
        "-o",
        raw,
        job.url,
      ]));
      if (job.vertical) {
        const rendered = finalPath + ".tmp.mp4";
        try {
          await exec("ffmpeg", [
            "-y", "-loglevel", "error", "-i", raw,
            "-vf", VERTICAL_FILTER,
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "copy",
            rendered,
          ]);
          await rename(rendered, finalPath);
        } finally {
          await Promise.all([rm(raw, { force: true }), rm(rendered, { force: true })]);
        }
      }
    }));

    const { size } = await stat(finalPath);
    return {
      ok: true,
      job,
      path: finalPath,
      ...moment,
      bytes: size,
      elapsedMs: Date.now() - t0,
      videoTitle: info.title,
      videoId: info.id,
      videoChannel: info.channel ?? info.uploader,
    };
  } catch (e) {
    return { ok: false, job, error: (e as Error).message, elapsedMs: Date.now() - t0 };
  }
}

// Fit the whole frame into 9:16 and pad with black. Never crop: what matters may be anywhere in the frame.
const VERTICAL_FILTER = "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1";

const laterBy = (iso: string, sec: number) => new Date(Math.round(Date.parse(iso) + sec * 1000)).toISOString();

type Moment = Pick<ClipResult, "sourceStart" | "durationSec" | "live" | "leadIn">;

/**
 * What makes two clips the same: the video and the moment, however the job wrote them (youtu.be or youtube.com, "1:23" or
 * 83). For a live stream that is the wall clock, since "the last minute" is another moment each time it is asked for.
 */
export function clipKey(r: Moment & Pick<ClipResult, "job" | "videoId">): unknown[] {
  const id = r.videoId ?? r.job.url;
  if (!r.live) return [id, r.sourceStart, r.durationSec];
  // A stream that gives no wall clock has no moment to recognise later: every clip of it is a new one.
  return [id, r.live.from ? laterBy(r.live.from, r.leadIn ?? 0) : randomUUID(), r.live.to];
}

function plainOutput(job: ClipJob, info: RawInfo, outDir: string, range: string, moment: Moment, taken?: Set<string>): OutputRequest {
  const clip = clipKey({ ...moment, job, videoId: info.id });
  return { dir: outDir, name: slug(job.label ?? `${info.id}_${range}`), ending: `${job.vertical ? "_vertical" : ""}.mp4`, clip, job, taken };
}

// ---------- live streams ----------

export interface HlsSegment {
  seq: number;
  /** Seconds from the start of the playlist window. */
  start: number;
  dur: number;
  url: string;
  /** Wall-clock start, epoch ms (from EXT-X-PROGRAM-DATE-TIME). */
  pdt?: number;
}

export function parsePlaylist(text: string): HlsSegment[] {
  const segs: HlsSegment[] = [];
  let seq = 0;
  let t = 0;
  let dur = 0;
  let pdt: number | undefined;
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = Number(l.slice(22));
    else if (l.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) pdt = Date.parse(l.slice(25));
    else if (l.startsWith("#EXTINF:")) dur = parseFloat(l.slice(8));
    else if (l && !l.startsWith("#")) {
      segs.push({ seq, start: t, dur, url: l, pdt });
      seq++;
      t += dur;
      if (pdt !== undefined) pdt += dur * 1000;
    }
  }
  return segs;
}

/** Longest a live playlist request may take, body included. */
const PLAYLIST_TIMEOUT_MS = 30_000;

export async function fetchPlaylist(url: string, signal?: AbortSignal): Promise<HlsSegment[]> {
  // The 30 s limit and the caller's signal are combined by hand: AbortSignal.any is missing in Node 20.0 to 20.2.
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, PLAYLIST_TIMEOUT_MS);
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let text: string;
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`Live playlist request failed: HTTP ${res.status}`);
    text = await res.text();
  } catch (e) {
    if (timedOut && !signal?.aborted) throw new Error(`Live playlist request timed out after ${PLAYLIST_TIMEOUT_MS / 1000} s`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  const segs = parsePlaylist(text);
  if (!segs.length) throw new Error("Live playlist is empty.");
  return segs;
}

/**
 * Resolves a live-stream time to seconds within the DVR window.
 * Accepts "now", negative offsets from the live edge (-90, "-1:30"), or ISO timestamps.
 */
export function resolveLiveTime(t: string | number, segs: HlsSegment[]): number {
  const last = segs[segs.length - 1];
  const edge = last.start + last.dur;
  if (typeof t === "string" && /^now$/i.test(t.trim())) return edge;
  if (typeof t === "string" && /^\d{4}-\d{2}-\d{2}T/.test(t.trim())) {
    const ms = Date.parse(t);
    if (Number.isNaN(ms)) throw new Error(`Invalid timestamp: "${t}"`);
    if (segs[0].pdt === undefined) throw new Error("This stream doesn't expose wall-clock times; use offsets like -90.");
    return (ms - segs[0].pdt) / 1000;
  }
  const v = parseTime(t);
  if (v > 0)
    throw new Error(
      `For live streams, use "now", negative offsets from the live edge (e.g. start: -90, end: -30), or ISO timestamps. Got "${t}".`,
    );
  return edge + v;
}

function pickLiveFormats(info: RawInfo, maxHeight: number) {
  const hls = (info.formats ?? []).filter((f) => f.protocol?.startsWith("m3u8") && f.url);
  const video = hls
    .filter((f) => f.vcodec && f.vcodec !== "none" && (f.height ?? 0) <= maxHeight)
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.tbr ?? 0) - (a.tbr ?? 0))[0];
  if (!video) throw new Error("No HLS stream found for this live video.");
  // YouTube's live HLS video renditions are usually video-only; pair with the best audio rendition.
  const audio =
    video.acodec && video.acodec !== "none"
      ? undefined
      : hls
          // yt-dlp often reports live audio renditions' acodec as unknown (null).
          .filter((f) => f.vcodec === "none" && f.acodec !== "none")
          .sort((a, b) => (b.tbr ?? 0) - (a.tbr ?? 0) || Number(b.format_id) - Number(a.format_id))[0];
  return { video, audio };
}

export async function downloadSegments(segs: HlsSegment[], file: string, signal?: AbortSignal): Promise<void> {
  const bufs: Buffer[] = new Array(segs.length);
  let next = 0;
  const worker = async () => {
    while (next < segs.length) {
      const i = next++;
      bufs[i] = await withRetry(async () => {
        const r = await fetch(segs[i].url, { signal });
        if (!r.ok) throw new Error(`Segment ${segs[i].seq} failed: HTTP ${r.status}`);
        return Buffer.from(await r.arrayBuffer());
      }, signal);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, segs.length) }, worker));
  await writeFile(file, Buffer.concat(bufs));
}

async function createLiveClip(job: ClipJob, info: RawInfo, outDir: string, t0: number, taken?: Set<string>): Promise<ClipResult> {
  const { video, audio } = pickLiveFormats(info, job.maxHeight ?? 1080);
  const [vSegs, aSegs] = await Promise.all([fetchPlaylist(video.url), audio ? fetchPlaylist(audio.url) : undefined]);

  const window = vSegs[vSegs.length - 1].start + vSegs[vSegs.length - 1].dur;
  const start = resolveLiveTime(job.start, vSegs);
  const end = resolveLiveTime(job.end, vSegs);
  checkLength(start, end, job);
  if (start < 0)
    throw new Error(`That's further back than YouTube keeps for this stream (about the last ${Math.floor(window / 60)} min).`);
  if (end > window + 1) throw new Error("end is in the future. Wait until it has aired, then retry.");

  const vSel = vSegs.filter((s) => s.start + s.dur > start && s.start < end);
  const seqs = new Set(vSel.map((s) => s.seq));
  const aSel = aSegs?.filter((s) => seqs.has(s.seq));
  // Re-encoding 720p60+ is slow, so by default copy streams and start on the
  // segment's keyframe. YouTube live segments each begin with one.
  const reencode = !!(job.vertical || job.precise);
  const from = reencode ? start : vSel[0].start;
  const offset = from - vSel[0].start;
  const wall = (sec: number) =>
    vSegs[0].pdt !== undefined ? new Date(Math.round(vSegs[0].pdt + sec * 1000)).toISOString() : undefined;
  const moment = { durationSec: end - from, live: { from: wall(from), to: wall(end) }, leadIn: start - from };

  const stamp = (wall(from) ?? `${Date.now()}`).replace(/[:.]/g, "-").slice(0, 19);
  const output = plainOutput(job, info, outDir, `live-${stamp}`, moment, taken);

  const finalPath = await withOutput(output, (finalPath) => limiter.run(async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-"));
    try {
      const vFile = path.join(tmp, "v.ts");
      const aFile = path.join(tmp, "a.ts");
      await Promise.all([downloadSegments(vSel, vFile), aSel?.length ? downloadSegments(aSel, aFile) : undefined]);
      const hasAudio = !!aSel?.length;
      const aOffset = hasAudio ? from - vSel.find((s) => s.seq === aSel![0].seq)!.start : 0;
      await exec("ffmpeg", [
        "-y", "-loglevel", "error",
        ...(offset > 0 ? ["-ss", String(offset)] : []), "-i", vFile,
        ...(hasAudio ? [...(aOffset > 0 ? ["-ss", String(aOffset)] : []), "-i", aFile] : []),
        "-t", String(end - from),
        "-map", "0:v:0", ...(hasAudio ? ["-map", "1:a:0"] : ["-map", "0:a?"]),
        ...(job.vertical ? ["-vf", VERTICAL_FILTER] : []),
        ...(reencode ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"] : ["-c:v", "copy"]),
        "-c:a", "aac", "-b:a", "160k",
        "-movflags", "+faststart",
        `${finalPath}.part.mp4`,
      ]);
      await rename(`${finalPath}.part.mp4`, finalPath);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }));

  const { size } = await stat(finalPath);
  return {
    ok: true,
    job,
    path: finalPath,
    ...moment,
    bytes: size,
    elapsedMs: Date.now() - t0,
    videoTitle: info.title,
    videoId: info.id,
    videoChannel: info.channel ?? info.uploader,
  };
}

/** Extras for roundups: the source chip text, joinable audio, and an injectable plain-clip cutter (tests). */
export interface ViralExtras {
  /** Text for the source chip, or a function of the cut clip (its channel is known only after the cut). */
  sourceLabel?: string | ((base: ClipResult) => string | undefined);
  normalizeAudio?: boolean;
  cut?: (job: ClipJob, outDir: string) => Promise<ClipResult>;
  /** See `createClip`. */
  taken?: Set<string>;
}

/**
 * Cuts a plain clip into a temp dir, gets word timings (YouTube captions for
 * VODs, local whisper.cpp for live streams or videos without captions), then
 * renders the 9:16 viral version.
 */
export async function createViralClip(job: ClipJob, outDir: string, extras: ViralExtras = {}): Promise<ClipResult> {
  const t0 = Date.now();
  let tmp: string | undefined;
  try {
    // Fail before downloading anything if the focus value is malformed.
    const focus = parseFocus(job.focus);
    tmp = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-src-"));
    const base = await (extras.cut ?? cutClip)({ ...job, style: "plain", vertical: false, label: "src", description: undefined }, tmp);
    if (!base.ok) return { ...base, job, elapsedMs: Date.now() - t0 };

    const warnings: string[] = [];
    const lead = base.leadIn ?? 0;
    let words: Word[] | undefined;
    const captionFixes: CaptionFix[] = [];
    if (job.captions !== false) {
      // Names from the video's metadata (already fetched for the cut) fix misheard words and prime whisper.
      const meta = await cachedRawInfo(job.url);
      const vocabulary =
        job.autoFix === false
          ? []
          : buildVocabulary(meta ?? { title: base.videoTitle, channel: base.videoChannel });
      // Burned-in captions only: sound tags out, explicit corrections, then automatic name fixes.
      const clean = (w: Word[] | undefined) => {
        if (!w) return w;
        const r = cleanCaptionWords(w, { corrections: job.corrections, autoFix: job.autoFix, vocabulary });
        captionFixes.push(...r.fixes);
        return r.words;
      };
      if (base.sourceStart !== undefined)
        words = clean(await getWords(job.url, base.sourceStart, base.sourceStart + base.durationSec!).catch(() => undefined));
      if (!words?.length) {
        captionFixes.length = 0;
        words = await limiter.run(() => transcribeLocal(base.path!, vocabularyPrompt(vocabulary))).then(
          // Re-base whisper's timings past any keyframe lead-in that renderViral trims off.
          (w) => clean(w?.map((x) => ({ ...x, start: x.start - lead, end: x.end - lead })).filter((x) => x.end > 0)),
        ).catch((e) => {
          warnings.push(`Local transcription failed: ${(e as Error).message}`);
          return undefined;
        });
      }
      const transcribed = words !== undefined;
      if (!words?.length && transcribed && !warnings.length) warnings.push("No speech detected in this clip; rendered without captions.");
      else if (!words?.length && !warnings.length)
        warnings.push(
          `No captions: ${base.live ? "live streams have no YouTube captions" : "this video has no captions"}. ` +
            `Install whisper.cpp and run \`clipsfarm setup\` to transcribe locally (model: ${WHISPER_MODEL}).`,
        );
    }

    const at = base.sourceStart !== undefined ? formatTime(base.sourceStart) : base.live?.from ?? String(Date.now());
    const name = slug(job.label ?? `${(base.videoTitle ?? "clip").slice(0, 40)}-${at}`);
    const output = { dir: outDir, name, ending: "_viral.mp4", clip: clipKey(base), job, taken: extras.taken };
    const dest = await withOutput(output, async (dest) => {
      const rendered = await limiter.run(() =>
        renderViral(base.path!, dest, words, {
          title: job.title ?? base.videoTitle,
          captions: job.captions,
          background: job.background,
          accent: job.accent,
          trimStart: lead,
          layout: job.layout,
          focus,
          sourceLabel: typeof extras.sourceLabel === "function" ? extras.sourceLabel(base) : extras.sourceLabel,
          normalizeAudio: extras.normalizeAudio,
        }),
      );
      warnings.push(...rendered.warnings);
    });
    const { size } = await stat(dest);
    const live = base.live?.from ? { ...base.live, from: laterBy(base.live.from, lead) } : base.live;
    return {
      ...base,
      job,
      path: dest,
      live,
      leadIn: undefined,
      durationSec: base.durationSec! - lead,
      bytes: size,
      elapsedMs: Date.now() - t0,
      ...(warnings.length ? { warnings } : {}),
      ...(captionFixes.length ? { captionFixes } : {}),
    };
  } catch (e) {
    return { ok: false, job, error: (e as Error).message, elapsedMs: Date.now() - t0 };
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}

/** Runs all jobs concurrently (bounded by the shared limiter). Never throws; check `ok` per result. */
export function createClips(jobs: ClipJob[], outDir: string): Promise<ClipResult[]> {
  const taken = new Set<string>();
  return Promise.all(jobs.map((j) => createClip(j, outDir, taken)));
}
