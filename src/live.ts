/**
 * Following a stream that is live right now: keep a rolling whisper.cpp
 * transcript of it and cut a clip by itself when a phrase you named is said
 * (and, opt-in, when the AI picker spots a strong moment).
 *
 * The pure parts (phrase matching, the rolling transcript, trigger planning,
 * header text) are plain functions and classes so they can be tested offline.
 * The loop in `followLive` takes every outside effect (playlists, segments,
 * whisper, the AI picker, cutting, inbox, clock, sleep) as an injectable
 * dependency; the real ones are the defaults.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createClip,
  downloadSegments,
  exitWhenPrinted,
  fetchPlaylist,
  forgetRawInfo,
  formatTime,
  getRawInfo,
  hasCommand,
  limiter,
  primeRawInfo,
  withRetry,
  ytdlp,
  type ClipJob,
  type ClipResult,
  type HlsSegment,
  type RawInfo,
  type TranscriptSegment,
  type Word,
} from "./core.js";
import { killChildren, shieldChildren } from "./children.js";
import { hasClaudeCli, pickWithAI, type AIPicks, type Moment } from "./pick.js";
import { resolveTool } from "./tools.js";
import { transcribeLocal, WHISPER_MODEL } from "./viral.js";
import { addInboxClip, notify, type PickRecord } from "./watch.js";
import { excerptFor } from "./taste.js";

// ---------- settings ----------

export const DEFAULTS = {
  minutes: 60,
  maxMinutes: 720,
  before: 20,
  after: 10,
  pollSec: 15,
  cooldownSec: 90,
  maxClips: 20,
  aiEverySec: 120,
} as const;

/** Rolling transcript kept in memory. */
const KEEP_MS = 10 * 60_000;
/** Seconds of audio read on the first pass. */
const FIRST_PASS_SEC = 20;
/** Segments of overlap replayed before new audio, so words cut at a boundary are heard whole. */
const CONTEXT_SEGMENTS = 2;
/** Most new audio transcribed in one pass; older audio is skipped (and reported) when we fall behind. */
const MAX_PASS_SEC = 120;
/** Words ending this close to the end of a window may be cut in half, so they wait for the next pass. */
const TAIL_MS = 1500;
/** A phrase's words must follow each other within this gap. */
const MAX_WORD_GAP_MS = 3000;
/** A clip is cut once its end has aired by this much. */
const AIRED_MARGIN_MS = 3000;
/** A stream whose playlist has not moved for this long is over. */
const STALL_END_MS = 60_000;
/** Look at the stream's metadata once the playlist has been still this long. */
const STALL_CHECK_MS = 30_000;
const MAX_MERGED_SEC = 120;
const MAX_FAILURES = 8;
/** Longest wait for clips already triggered once a follow is asked to stop. */
const DRAIN_MAX_MS = 90_000;
/** Longest wait for cuts already running when the follow ends. Past it the follow stops and says so. */
const CUT_WAIT_MAX_MS = 5 * 60_000;
/** `clipsfarm live` ends its process, and any cut with it, so it waits this much longer before it takes a cut for stuck. */
const EXIT_WAIT_MAX_MS = 30 * 60_000;
/** Longest a playlist read, a metadata lookup or a whisper pass may take. Past it a read of the follow loop counts as a failure and is retried. */
const FETCH_LIMIT_MS = 30_000;
const PEEK_LIMIT_MS = 90_000;
const TRANSCRIBE_LIMIT_MS = 180_000;
const AI_WINDOW_MS = 3 * 60_000;
/** AI moments ending this close to the newest heard word are still unfolding. */
const AI_EDGE_MS = 10_000;

export const WHISPER_MISSING = `Local transcription isn't set up. Install whisper.cpp and run \`clipsfarm setup\` (model: ${WHISPER_MODEL}).`;

// ---------- words and phrases ----------

export interface LiveWord {
  /** Counts up for every word ever committed, so "new since the last scan" survives trimming. */
  id: number;
  /** Wall-clock milliseconds since the epoch. */
  start: number;
  end: number;
  text: string;
  /** Lowercase letters and digits only. */
  norm: string;
}

/** Lowercase, accents and punctuation removed: "Don't!" -> "dont". */
export function normalizeWord(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export interface Phrase {
  /** The phrase as the user wrote it, for messages. */
  text: string;
  words: string[];
}

/** Splits user input into phrases: commas and newlines separate them, empty and duplicate ones are dropped. */
export function parsePhrases(input: string[] | string | undefined): Phrase[] {
  const parts = (Array.isArray(input) ? input : input ? [input] : []).flatMap((s) => s.split(/[,\n]/));
  const seen = new Set<string>();
  const out: Phrase[] = [];
  for (const part of parts) {
    const text = part.trim();
    const words = text.split(/\s+/).map(normalizeWord).filter(Boolean);
    const key = words.join(" ");
    if (!words.length || seen.has(key)) continue;
    seen.add(key);
    out.push({ text, words });
  }
  return out;
}

/** True when `a` and `b` differ by at most one inserted, deleted or changed letter. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** One heard word against one phrase word. Whisper's small model mishears, so long words may differ by a letter. */
export function wordMatches(heard: string, wanted: string): boolean {
  return heard === wanted || (wanted.length >= 5 && withinOneEdit(heard, wanted));
}

export interface PhraseHit {
  phrase: Phrase;
  startId: number;
  endId: number;
  startMs: number;
  endMs: number;
}

/**
 * Finds phrases whose last word is new (id >= firstNewId), so every spoken
 * occurrence is reported once however often the transcript is scanned.
 */
export function findPhrases(words: LiveWord[], phrases: Phrase[], firstNewId: number): PhraseHit[] {
  const base = words.findIndex((w) => w.id >= firstNewId);
  if (base < 0) return [];
  const hits: PhraseHit[] = [];
  for (const phrase of phrases) {
    const n = phrase.words.length;
    for (let i = Math.max(0, base - (n - 1)); i + n <= words.length; i++) {
      let ok = true;
      for (let j = 0; j < n && ok; j++) {
        ok = wordMatches(words[i + j].norm, phrase.words[j]) && (j === 0 || words[i + j].start - words[i + j - 1].end <= MAX_WORD_GAP_MS);
      }
      if (!ok || words[i + n - 1].id < firstNewId) continue;
      hits.push({ phrase, startId: words[i].id, endId: words[i + n - 1].id, startMs: words[i].start, endMs: words[i + n - 1].end });
    }
  }
  return hits.sort((a, b) => a.startMs - b.startMs);
}

// ---------- the rolling transcript ----------

export class RollingTranscript {
  words: LiveWord[] = [];
  private nextWordId = 0;
  /** Everything up to this time is final; later passes only add words after it. */
  committedMs = -Infinity;

  constructor(private readonly keepMs = KEEP_MS, private readonly tailMs = TAIL_MS) {}

  /** The id the next committed word will get. */
  get nextId(): number {
    return this.nextWordId;
  }

  /**
   * Adds the words of one transcribed window that ends at `windowEndMs`. Words
   * already committed (the replayed overlap, matched by midpoint because
   * whisper re-times them slightly) are skipped. Words in the last moments of
   * the window may be cut off, so they wait for the next pass, unless `final`.
   * Returns the words added.
   */
  add(candidates: { start: number; end: number; text: string }[], windowEndMs: number, final = false): LiveWord[] {
    const added: LiveWord[] = [];
    for (const c of [...candidates].sort((a, b) => a.start - b.start)) {
      if ((c.start + c.end) / 2 <= this.committedMs) continue;
      if (!final && c.end > windowEndMs - this.tailMs) break;
      const norm = normalizeWord(c.text);
      if (!norm) continue;
      const word = { id: this.nextWordId++, start: c.start, end: Math.max(c.end, c.start), text: c.text.trim(), norm };
      this.words.push(word);
      added.push(word);
      this.committedMs = Math.max(this.committedMs, word.end);
    }
    this.trim();
    return added;
  }

  /** Forgets words older than the keep window. */
  trim(): void {
    if (!this.words.length) return;
    const cutoff = this.words[this.words.length - 1].end - this.keepMs;
    const i = this.words.findIndex((w) => w.end >= cutoff);
    if (i > 0) this.words.splice(0, i);
  }
}

export interface LiveLine {
  start: number;
  end: number;
  text: string;
  words: LiveWord[];
}

/** Groups words into lines at sentence ends, pauses and after 14 words. */
export function groupLines(words: LiveWord[]): LiveLine[] {
  const lines: LiveLine[] = [];
  let cur: LiveWord[] = [];
  const flush = () => {
    if (!cur.length) return;
    lines.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((w) => w.text).join(" "), words: cur });
    cur = [];
  };
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && (w.start - prev.end > 800 || cur.length >= 14)) flush();
    cur.push(w);
    if (/[.?!]$/.test(w.text)) flush();
  }
  flush();
  return lines;
}

/** Lines as picker input: seconds since `originMs`, with word timings. */
export function linesToSegments(lines: LiveLine[], originMs: number): TranscriptSegment[] {
  const sec = (ms: number) => Math.max(0, (ms - originMs) / 1000);
  return lines.map((l) => ({
    start: sec(l.start),
    end: sec(l.end),
    text: l.text,
    words: l.words.map((w): Word => ({ start: sec(w.start), end: sec(w.end), text: w.text })),
  }));
}

/**
 * Header text for a phrase clip: the sentence the phrase was said in, at most
 * `maxWords` words (kept around the phrase), first letter capitalised, no
 * trailing punctuation. Undefined when nothing usable is there.
 */
export function headerFromSentence(words: LiveWord[], startId: number, endId: number, maxWords = 10): string | undefined {
  const a = words.findIndex((w) => w.id === startId);
  const b = words.findIndex((w) => w.id === endId);
  if (a < 0 || b < a) return undefined;
  const ends = (w: LiveWord) => /[.?!…]["')\]]*$/.test(w.text);
  let from = a;
  while (from > 0 && a - from < 40 && !ends(words[from - 1])) from--;
  let to = b;
  while (to < words.length - 1 && to - b < 40 && !ends(words[to])) to++;
  let sentence = words.slice(from, to + 1);
  if (sentence.length > maxWords) {
    const first = Math.min(a - from, sentence.length - maxWords);
    sentence = sentence.slice(first, first + maxWords);
  }
  const text = sentence
    .map((w) => w.text)
    .join(" ")
    .replace(/^[\s"'“”‘’(\[,;:.\-–—…]+/, "")
    .replace(/[\s"'“”‘’)\],;:.!?\-–—…]+$/, "")
    .trim();
  return text ? text[0].toUpperCase() + text.slice(1) : undefined;
}

// ---------- segments and the wall clock ----------

/**
 * Gives every segment a wall-clock time. Real `pdt` values are kept. When the
 * stream has none, times are made up from the first playlist seen, assuming its
 * live edge is "now", and continued from there; `wallClock` then reads false.
 */
export class SegmentClock {
  wallClock = true;
  private known = new Map<number, { pdt: number; dur: number }>();

  constructor(private readonly now: () => number) {}

  stamp(segs: HlsSegment[]): HlsSegment[] {
    if (!segs.length || segs.every((s) => s.pdt !== undefined)) return segs;
    this.wallClock = false;
    const last = segs[segs.length - 1];
    const edge = last.start + last.dur;
    const out = segs.map((s) => {
      let pdt = this.known.get(s.seq)?.pdt;
      if (pdt === undefined) {
        const prev = this.known.get(s.seq - 1);
        pdt = prev ? prev.pdt + prev.dur * 1000 : this.now() - (edge - s.start) * 1000;
      }
      this.known.set(s.seq, { pdt, dur: s.dur });
      return { ...s, pdt };
    });
    for (const k of [...this.known.keys()]) if (k < last.seq - 400) this.known.delete(k);
    return out;
  }
}

export const segEnd = (s: HlsSegment): number => (s.pdt ?? 0) + s.dur * 1000;

/** Notices a playlist that has stopped advancing. */
export class StallDetector {
  private lastSeq: number | undefined;
  private movedAt: number;

  constructor(now: number) {
    this.movedAt = now;
  }

  /** Call after each playlist read; returns how long the playlist has been still, in ms. */
  seen(lastSeq: number, now: number): number {
    if (this.lastSeq === undefined || lastSeq > this.lastSeq) {
      this.lastSeq = lastSeq;
      this.movedAt = now;
    }
    return now - this.movedAt;
  }
}

/** The rendition to listen to: the smallest audio-only HLS one, else the smallest one that carries audio. */
export function pickListenFormat(info: Pick<RawInfo, "formats">): { url: string; audioOnly: boolean } {
  const hls = (info.formats ?? []).filter((f) => f.protocol?.startsWith("m3u8") && f.url);
  const audio = hls
    .filter((f) => f.vcodec === "none" && f.acodec !== "none")
    .sort((a, b) => (a.tbr ?? 1e9) - (b.tbr ?? 1e9) || Number(a.format_id) - Number(b.format_id))[0];
  if (audio) return { url: audio.url, audioOnly: true };
  const muxed = hls
    .filter((f) => f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none")
    .sort((a, b) => (a.height ?? 1e9) - (b.height ?? 1e9) || (a.tbr ?? 1e9) - (b.tbr ?? 1e9))[0];
  if (muxed) return { url: muxed.url, audioOnly: false };
  throw new Error("This stream has no HLS rendition with audio to listen to.");
}

const isLive = (info: RawInfo) => info.is_live === true || info.live_status === "is_live";

function liveCheck(info: RawInfo): void {
  if (info.live_status === "is_upcoming") throw new Error("This stream hasn't started yet.");
  if (!isLive(info))
    throw new Error("This video isn't live right now. For a regular video use get_transcript, or `clipsfarm transcript <url>`.");
}

// ---------- triggers ----------

export interface Trigger {
  kind: "phrase" | "ai";
  phrase?: string;
  /** Wall-clock ms the phrase began (phrase) or the moment started (ai). */
  atMs: number;
  startId?: number;
  endId?: number;
}

export interface PlannedClip {
  n: number;
  startMs: number;
  endMs: number;
  /** An AI hook; phrase clips build theirs from the transcript at cut time. */
  hook?: string;
  description?: string;
  fixes?: { from: string; to: string }[];
  score?: number;
  triggers: Trigger[];
  state: "waiting" | "cutting" | "done" | "failed";
}

export type PlanOutcome =
  | { kind: "added" | "merged"; clip: PlannedClip }
  /** `quiet`: an expected, frequent skip (a phrase inside its cooldown) that is not worth an event. */
  | { kind: "skipped"; reason: string; quiet?: boolean };

/**
 * Turns hits into clip ranges: honours the per-phrase cooldown, merges
 * overlapping triggers while the clip is still waiting to be cut, never
 * overlaps a clip already cut, and stops at `maxClips`.
 */
export class TriggerPlanner {
  clips: PlannedClip[] = [];
  private lastHit = new Map<string, number>();
  private count = 0;

  constructor(private readonly o: { before: number; after: number; cooldownSec: number; maxClips: number }) {}

  get full(): boolean {
    return this.count >= this.o.maxClips;
  }

  get waiting(): number {
    return this.clips.filter((c) => c.state === "waiting").length;
  }

  addPhrase(phrase: string, atMs: number, ids: { startId: number; endId: number }): PlanOutcome {
    const last = this.lastHit.get(phrase);
    if (last !== undefined && Math.abs(atMs - last) < this.o.cooldownSec * 1000)
      return { kind: "skipped", reason: `"${phrase}" was already triggered less than ${this.o.cooldownSec}s ago`, quiet: true };
    const out = this.place(
      { startMs: atMs - this.o.before * 1000, endMs: atMs + this.o.after * 1000 },
      { kind: "phrase", phrase, atMs, ...ids },
      true,
    );
    if (out.kind !== "skipped") this.lastHit.set(phrase, atMs);
    return out;
  }

  addMoment(m: { startMs: number; endMs: number; hook?: string; description?: string; fixes?: { from: string; to: string }[]; score?: number }): PlanOutcome {
    return this.place(m, { kind: "ai", atMs: m.startMs }, false, m);
  }

  private place(
    range: { startMs: number; endMs: number },
    trigger: Trigger,
    mayMerge: boolean,
    extra?: { hook?: string; description?: string; fixes?: { from: string; to: string }[]; score?: number },
  ): PlanOutcome {
    const overlapping = this.clips.filter((c) => c.startMs < range.endMs && range.startMs < c.endMs);
    if (overlapping.length) {
      const target = overlapping[0];
      if (!mayMerge) return { kind: "skipped", reason: "overlaps a clip already planned" };
      if (overlapping.length > 1 || target.state !== "waiting") return { kind: "skipped", reason: "overlaps a clip already being cut" };
      const startMs = Math.min(target.startMs, range.startMs);
      const endMs = Math.max(target.endMs, range.endMs);
      if ((endMs - startMs) / 1000 > MAX_MERGED_SEC) return { kind: "skipped", reason: `merging would make a clip longer than ${MAX_MERGED_SEC}s` };
      target.startMs = startMs;
      target.endMs = endMs;
      target.triggers.push(trigger);
      return { kind: "merged", clip: target };
    }
    if (this.full) return { kind: "skipped", reason: `already planned ${this.o.maxClips} clips (the limit)` };
    const clip: PlannedClip = { n: ++this.count, ...range, ...extra, triggers: [trigger], state: "waiting" };
    this.clips.push(clip);
    return { kind: "added", clip };
  }

  /**
   * Clips whose end has aired (the live edge is `marginMs` past it) and are not cut yet.
   * With `flush` (the stream ended or a stop was asked for) the rest are cut up to the edge.
   */
  takeReady(edgeMs: number, marginMs = AIRED_MARGIN_MS, flush = false): PlannedClip[] {
    const out: PlannedClip[] = [];
    for (const c of this.clips) {
      if (c.state !== "waiting") continue;
      if (c.endMs + marginMs > edgeMs) {
        if (!flush) continue;
        c.endMs = Math.min(c.endMs, edgeMs - 500);
        if (c.endMs - c.startMs < 3000) {
          c.state = "failed";
          continue;
        }
      }
      c.state = "cutting";
      out.push(c);
    }
    return out;
  }
}

// ---------- injected effects ----------

export interface RecordedClip {
  watchId: string;
  videoId: string;
  url: string;
  title: string;
  channel?: string;
  clip: string;
  note: string;
  /** What triggered the clip and what is said in it, for the inbox item's `picks` and the review page. */
  pick?: PickRecord;
}

export interface LiveDeps {
  /** Stream metadata; `fresh` asks YouTube again (expired URLs). */
  getInfo(url: string, fresh?: boolean): Promise<RawInfo>;
  /** Fresh metadata from YouTube that leaves the cached metadata (the one the cutter reads) alone. */
  peekInfo(url: string, signal?: AbortSignal): Promise<RawInfo>;
  /** Makes `info` the cached metadata for the stream. */
  adoptInfo(url: string, info: RawInfo): void;
  fetchPlaylist(url: string, signal?: AbortSignal): Promise<HlsSegment[]>;
  /** Words of the audio in these (consecutive) segments, in seconds from the start of the first. Throws when whisper is missing. */
  transcribe(segs: HlsSegment[], signal?: AbortSignal): Promise<Word[]>;
  pickAI(title: string, segs: TranscriptSegment[], durationSec: number, count: number, clipSec: number, signal?: AbortSignal): Promise<AIPicks>;
  hasClaude(): Promise<boolean>;
  cutClip(job: ClipJob, outDir: string): Promise<ClipResult>;
  /** Writes the inbox item and fires the desktop notification. */
  record(c: RecordedClip): Promise<void>;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  whisperReady(): boolean;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/** `signal` ends the whole call: it leaves the queue, stops the downloads and the ffmpeg and whisper children. */
async function transcribeSegments(segs: HlsSegment[], signal?: AbortSignal): Promise<Word[]> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-live-"));
  try {
    const file = path.join(tmp, "window.ts");
    const words = await limiter.run(async () => {
      await downloadSegments(segs, file, signal);
      return transcribeLocal(file, undefined, signal);
    }, signal);
    if (!words) throw new Error(WHISPER_MISSING);
    return words;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export const realDeps: LiveDeps = {
  getInfo: async (url, fresh) => {
    if (fresh) forgetRawInfo(url);
    await resolveTool("yt-dlp"); // a first use downloads it, which is not part of the time limit
    return limited(realDeps, (signal) => getRawInfo(url, signal), PEEK_LIMIT_MS, "The metadata lookup");
  },
  peekInfo: (url, signal) =>
    limiter.run(() => withRetry(() => ytdlp(["-J", "--no-playlist", "--no-warnings", url], undefined, signal), signal), signal).then((s) => JSON.parse(s) as RawInfo),
  adoptInfo: primeRawInfo,
  fetchPlaylist,
  transcribe: transcribeSegments,
  pickAI: (title, segs, durationSec, count, clipSec, signal) => pickWithAI(title, segs, durationSec, count, clipSec, [], [], "", signal),
  hasClaude: hasClaudeCli,
  cutClip: createClip,
  record: async (c) => {
    await addInboxClip({ watchId: c.watchId, videoId: c.videoId, url: c.url, title: c.title, channel: c.channel, foundAt: new Date().toISOString() }, c.clip, c.note, c.pick);
    await notify(`New live clip from "${c.title}"`);
  },
  now: () => Date.now(),
  sleep: abortableSleep,
  whisperReady: () => (hasCommand("whisper-cli") || hasCommand("whisper-cpp")) && existsSync(WHISPER_MODEL),
};

// ---------- reading a live stream once ----------

export interface LiveWindow {
  title: string;
  words: LiveWord[];
  /** Wall-clock ms of the live edge as of the end of the call (the playlist's edge plus the time spent transcribing). */
  edgeMs: number;
  /** False when the stream has no wall-clock times: word times are then relative to this call. */
  wallClock: boolean;
  audioOnly: boolean;
  /** Seconds of audio actually read (less than asked when the stream's window is shorter). */
  seconds: number;
}

/** Transcribes the last `seconds` of a stream that is live now. Words carry absolute wall-clock times. */
export async function transcribeLiveWindow(url: string, seconds: number, deps: LiveDeps = realDeps): Promise<LiveWindow> {
  if (!deps.whisperReady()) throw new Error(WHISPER_MISSING);
  const info = await deps.getInfo(url);
  liveCheck(info);
  const fmt = pickListenFormat(info);
  const clock = new SegmentClock(deps.now);
  const playlist = clock.stamp(await deps.fetchPlaylist(fmt.url));
  const fetchedAt = deps.now();
  const segs: HlsSegment[] = [];
  let acc = 0;
  for (let i = playlist.length - 1; i >= 0 && acc < seconds; i--) {
    segs.unshift(playlist[i]);
    acc += playlist[i].dur;
  }
  const rel = await deps.transcribe(segs);
  const base = segs[0].pdt!;
  const roll = new RollingTranscript(Infinity);
  const readEdge = segEnd(playlist[playlist.length - 1]);
  roll.add(
    rel.map((w) => ({ start: base + w.start * 1000, end: base + w.end * 1000, text: w.text })),
    readEdge,
    true,
  );
  // Transcribing takes a while and the live edge keeps moving: report offsets from where it is now, not where it was.
  const edgeMs = readEdge + (deps.now() - fetchedAt);
  return { title: info.title, words: roll.words, edgeMs, wallClock: clock.wallClock, audioOnly: fmt.audioOnly, seconds: acc };
}

/** `[-1:32] text` lines: offsets from the live edge, usable as `start` / `end` in create_clips. */
export function formatLiveLines(w: LiveWindow): string {
  const lines = groupLines(w.words).map((l) => `[-${formatTime(Math.max(0, Math.round((w.edgeMs - l.start) / 1000)))}] ${l.text}`);
  const edge = w.wallClock ? ` (${new Date(w.edgeMs).toISOString()})` : "";
  const head = `Live edge${edge}. Times are offsets back from it; it moves on in real time, so cut soon after reading.`;
  return lines.length ? `${head}\n${lines.join("\n")}` : `${head}\nNo speech heard in the last ${Math.round(w.seconds)}s.`;
}

// ---------- following ----------

export interface FollowOptions {
  url: string;
  phrases?: string[];
  ai?: boolean;
  minutes?: number;
  before?: number;
  after?: number;
  title?: string;
  style?: "plain" | "viral";
  outDir?: string;
  pollSec?: number;
  cooldownSec?: number;
  maxClips?: number;
  /** Seconds between AI looks at the last 3 minutes. Default 120. */
  aiEverySec?: number;
  onEvent?: (e: LiveEvent) => void;
  deps?: Partial<LiveDeps>;
}

export type LiveEvent =
  | { type: "started"; at: number; message: string }
  | { type: "heard"; at: number; message: string; heardSec: number; lastLine?: string }
  | { type: "trigger"; at: number; message: string; kind: "phrase" | "ai"; merged: boolean; spokenAt: number; startMs: number; endMs: number }
  | { type: "skipped"; at: number; message: string }
  | { type: "ai"; at: number; message: string; found: number }
  | { type: "clip"; at: number; message: string; path: string; spokenAt: number; delaySec: number }
  | { type: "clip_failed"; at: number; message: string }
  | { type: "warning"; at: number; message: string }
  | { type: "stopped"; at: number; message: string; reason: string };

export interface FollowStatus {
  id: string;
  url: string;
  videoId: string;
  title: string;
  /** "running", "finishing clips" or "stopped". */
  state: "running" | "finishing clips" | "stopped";
  /** Why it stopped, once it has. */
  reason?: string;
  startedAt: string;
  heardSec: number;
  lastLine?: string;
  phrases: string[];
  ai: boolean;
  /** False when the stream gives no wall-clock times; clip times are then estimated. */
  wallClock: boolean;
  triggers: number;
  clips: string[];
  /** Clips triggered but not finished. */
  pending: number;
  /** Clips that could not be cut. */
  failed: number;
  warnings: string[];
}

export interface FollowHandle {
  id: string;
  /** Stops listening, finishes clips already triggered, then resolves. */
  stop(): Promise<void>;
  status(): FollowStatus;
  /** Resolves when the follow has fully stopped. */
  done: Promise<void>;
  /** Resolves when every cut has finished and is in the inbox, also the ones `done` stopped waiting for. */
  cuts(): Promise<unknown>;
}

const follows = new Map<string, FollowHandle>();
/** Ids being set up right now: reserved before the first `await` after the stream is known, so two starts cannot both pass. */
const starting = new Set<string>();

export const listFollows = (): FollowStatus[] => [...follows.values()].map((f) => f.status());
export const getFollow = (id: string): FollowHandle | undefined => follows.get(id);

/** Thrown by a time-limited read that gave way because a stop was requested. It is not a failure. */
class Interrupted extends Error {
  constructor() {
    super("interrupted by a stop request");
  }
}

/**
 * Runs a network or whisper call with a time limit (measured with `deps.sleep`). A `stop` signal ends it early with
 * `Interrupted`. `work` gets a signal that is aborted when the limit passes, when it is stopped and when it settles, so
 * the abandoned call really stops (and frees its queue slot). The timer starts after one turn of the event loop, so a
 * call that returns at once never starts it.
 */
function limited<T>(deps: Pick<LiveDeps, "sleep">, work: (signal: AbortSignal) => Promise<T>, limitMs: number, what: string, stop?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (stop?.aborted) return reject(new Interrupted());
    const ac = new AbortController();
    let over = false;
    let timer: NodeJS.Immediate | undefined;
    const end = (settle: () => void) => {
      if (over) return;
      over = true;
      ac.abort();
      if (timer) clearImmediate(timer);
      stop?.removeEventListener("abort", onStop);
      settle();
    };
    const onStop = () => end(() => reject(new Interrupted()));
    stop?.addEventListener("abort", onStop);
    timer = setImmediate(() => {
      timer = undefined;
      void deps.sleep(limitMs, ac.signal).then(() => end(() => reject(new Error(`${what} timed out after ${Math.round(limitMs / 1000)} s`))), () => {});
    });
    let p: Promise<T>;
    try {
      p = work(ac.signal);
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then((v) => end(() => resolve(v)), (e) => end(() => reject(e)));
  });
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clock12 = (ms: number) => new Date(ms).toLocaleTimeString("en-GB");

function needNumber(name: string, v: number | undefined, fallback: number, min: number, max = Infinity): number {
  if (v === undefined) return fallback;
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${name} must be a number from ${min}${Number.isFinite(max) ? ` to ${max}` : " up"}; got ${v}.`);
  return v;
}

/**
 * Starts following a stream. Validates and resolves the stream first (so a bad
 * URL, a stream that is not live or a missing whisper fail here), then listens
 * in the background until time is up, the stream ends, `maxClips` is reached
 * or `stop()` is called.
 */
export async function followLive(opts: FollowOptions): Promise<FollowHandle> {
  let reserved: string | undefined;
  try {
    return await startFollow(opts, (id) => {
      if ([...follows.values()].some((f) => f.id === id && f.status().state !== "stopped") || starting.has(id))
        throw new Error(`Already following this stream (id ${id}). Stop it first with stop_follow.`);
      starting.add(id);
      reserved = id;
    });
  } finally {
    // Whatever went wrong after the reservation, the id must not stay reserved. On success the handle is already in `follows`.
    if (reserved) starting.delete(reserved);
  }
}

async function startFollow(opts: FollowOptions, reserve: (id: string) => void): Promise<FollowHandle> {
  const deps: LiveDeps = { ...realDeps, ...opts.deps };
  const phrases = parsePhrases(opts.phrases);
  let ai = !!opts.ai;
  if (!phrases.length && !ai) throw new Error("Give at least one phrase to listen for, or turn on AI spotting (ai: true).");
  const minutes = needNumber("minutes", opts.minutes, DEFAULTS.minutes, 0.1, DEFAULTS.maxMinutes);
  const before = needNumber("before", opts.before, DEFAULTS.before, 0, 120);
  const after = needNumber("after", opts.after, DEFAULTS.after, 0, 120);
  if (before + after < 3) throw new Error("before + after must add up to at least 3 seconds.");
  const pollSec = needNumber("pollSec", opts.pollSec, DEFAULTS.pollSec, 1);
  const cooldownSec = needNumber("cooldownSec", opts.cooldownSec, DEFAULTS.cooldownSec, 0);
  const maxClips = needNumber("maxClips", opts.maxClips, DEFAULTS.maxClips, 1);
  const aiEverySec = needNumber("aiEverySec", opts.aiEverySec, DEFAULTS.aiEverySec, 1);
  const style = opts.style ?? "viral";
  const outDir = path.resolve(opts.outDir ?? "clips");
  const emit = (e: LiveEvent) => {
    try {
      opts.onEvent?.(e);
    } catch {
      // A broken listener must not stop the follow.
    }
  };

  if (!deps.whisperReady()) throw new Error(WHISPER_MISSING);
  let info = await deps.getInfo(opts.url);
  liveCheck(info);
  let fmt = pickListenFormat(info);
  const videoId = info.id;
  const id = `live-${videoId}`;
  reserve(id);

  const warnings: string[] = [];
  const warn = (message: string) => {
    if (warnings.includes(message)) return;
    warnings.push(message);
    emit({ type: "warning", at: deps.now(), message });
  };
  if (ai && !(await deps.hasClaude())) {
    if (!phrases.length) throw new Error("AI spotting needs the Claude Code CLI (`claude`) on PATH, and it wasn't found. Give phrases instead, or install it.");
    ai = false;
    warn("The Claude Code CLI (`claude`) wasn't found, so AI spotting is off; listening for phrases only.");
  }

  const startedAtMs = deps.now();
  const deadline = startedAtMs + minutes * 60_000;
  const clock = new SegmentClock(deps.now);
  const roll = new RollingTranscript();
  const planner = new TriggerPlanner({ before, after, cooldownSec, maxClips });
  const stall = new StallDetector(startedAtMs);
  const inflight = new Set<Promise<void>>();
  const madeClips: string[] = [];
  let triggers = 0;
  let heardSec = 0;
  let lastSeq: number | undefined;
  let originMs: number | undefined;
  let edgeMs = 0;
  let edgeAt = startedAtMs;
  let stopRequested = false;
  let streamOver = false;
  let failedClips = 0;
  let stopReason: string | undefined;
  let phase: "listening" | "draining" | "stopped" = "listening";
  /** When the follow started finishing: the drain deadline counts from here. */
  let drainStart = 0;
  let wake: (() => void) | undefined;
  let nextAiAt = startedAtMs + aiEverySec * 1000;
  let aiBusy = false;
  let aiRun: Promise<void> | undefined;
  /** Aborted by stop(): a time-limited read made while listening gives way at once. */
  const stopAbort = new AbortController();
  /** Set once `waitForCuts` has given up on stuck cuts: one follow gets one wait, and says so once. */
  let gaveUpOnCuts = false;
  /** Aborted as soon as the follow leaves the listening phase, so a running AI look ends at once. */
  const aiAbort = new AbortController();
  let aiFailures = 0;
  const aiMoments: Moment[] = [];
  let lastHeardEventAt = startedAtMs;
  const startedIso = new Date(startedAtMs).toISOString();

  const lastLine = () => {
    const l = groupLines(roll.words.slice(-30)).pop();
    return l?.text;
  };

  const status = (): FollowStatus => ({
    id,
    url: opts.url,
    videoId,
    title: info.title,
    state: phase === "stopped" ? "stopped" : phase === "draining" ? "finishing clips" : "running",
    ...(phase === "stopped" ? { reason: stopReason } : {}),
    startedAt: startedIso,
    heardSec: Math.round(heardSec),
    lastLine: lastLine(),
    phrases: phrases.map((p) => p.text),
    ai,
    wallClock: clock.wallClock,
    triggers,
    clips: [...madeClips],
    pending: planner.clips.filter((c) => c.state === "waiting" || c.state === "cutting").length,
    failed: failedClips,
    warnings: [...warnings],
  });

  const finish = (reason: string) => {
    stopReason ??= reason;
    aiAbort.abort();
  };

  // A time-limited read. While listening it gives way to a stop request; while draining it gets at most the time left
  // until the drain deadline (and at least a second).
  const bounded = <T>(work: (signal: AbortSignal) => Promise<T>, normalLimitMs: number, what: string): Promise<T> =>
    limited(
      deps,
      work,
      phase === "draining" ? Math.max(1000, Math.min(normalLimitMs, DRAIN_MAX_MS - (deps.now() - drainStart))) : normalLimitMs,
      what,
      phase === "listening" ? stopAbort.signal : undefined,
    );

  // Waits for cuts already running, at most CUT_WAIT_MAX_MS: a cut that hangs must not hang the follow.
  // The wait is one budget per follow: once it has given up, later calls return at once.
  const waitForCuts = async (): Promise<void> => {
    if (gaveUpOnCuts) return;
    const t0 = deps.now();
    while (inflight.size && deps.now() - t0 < CUT_WAIT_MAX_MS) {
      const ac = new AbortController();
      await Promise.race([Promise.all([...inflight]), deps.sleep(1000, ac.signal)]);
      ac.abort();
    }
    if (inflight.size) {
      gaveUpOnCuts = true;
      warn(`${inflight.size} clip${inflight.size === 1 ? " was" : "s were"} still being cut when the follow stopped; they may still finish.`);
    }
  };

  // Start/end as the clip tools take them: ISO wall-clock times, or offsets from the live edge when the stream has no wall clock.
  const jobTimes = (c: PlannedClip): { start: string | number; end: string | number } => {
    if (clock.wallClock) return { start: new Date(c.startMs).toISOString(), end: new Date(c.endMs).toISOString() };
    // Once the stream is over the edge stopped moving, whatever time has passed since the last read.
    const edgeNow = streamOver ? edgeMs : edgeMs + (deps.now() - edgeAt);
    const rel = (ms: number) => (ms - edgeNow) / 1000;
    return { start: Math.min(-1, Number(rel(c.startMs).toFixed(1))), end: rel(c.endMs) >= -1 ? "now" : Number(rel(c.endMs).toFixed(1)) };
  };

  const describe = (c: PlannedClip): string =>
    c.triggers
      .map((t) => (t.kind === "phrase" ? `phrase "${t.phrase}" said at ${clock12(t.atMs)}` : `AI pick at ${clock12(t.atMs)}${c.score ? ` (score ${c.score})` : ""}`))
      .join("; ");

  const cut = async (c: PlannedClip): Promise<void> => {
    try {
      const first = c.triggers.find((t) => t.kind === "phrase" && t.startId !== undefined);
      const header = opts.title ?? c.hook ?? (first ? headerFromSentence(roll.words, first.startId!, first.endId!) : undefined);
      const times = jobTimes(c);
      const job: ClipJob = {
        url: opts.url,
        ...times,
        style,
        ...(style === "plain" ? { vertical: true } : {}),
        ...(header ? { title: header } : {}),
        ...(c.description ? { description: c.description } : {}),
        ...(c.fixes?.length ? { corrections: c.fixes } : {}),
      };
      let r = await deps.cutClip(job, outDir);
      // The listened-to rendition can run a few seconds ahead of the one the clip is cut from.
      for (let i = 0; i < 4 && !r.ok && /in the future/.test(r.error ?? ""); i++) {
        await deps.sleep(4000);
        r = await deps.cutClip({ ...job, ...jobTimes(c) }, outDir);
      }
      if (!r.ok) {
        c.state = "failed";
        failedClips++;
        const why = streamOver ? `the stream ended before the clip could be cut (${r.error})` : r.error;
        warn(`A clip failed: ${why}`);
        emit({ type: "clip_failed", at: deps.now(), message: `Clip failed (${describe(c)}): ${why}` });
        return;
      }
      c.state = "done";
      const finishedAt = deps.now();
      const spokenAt = c.triggers[0].atMs;
      const delaySec = Math.round((finishedAt - spokenAt) / 1000);
      madeClips.push(r.path!);
      for (const w of r.warnings ?? []) warn(`${path.basename(r.path!)}: ${w}`);
      const note = `${describe(c)}; clip ready ${clock12(finishedAt)}, ${delaySec}s after.`;
      const said = roll.words.map((w) => ({ start: w.start / 1000, end: w.end / 1000, text: w.text }));
      const excerpt = excerptFor(said, c.startMs / 1000, c.endMs / 1000);
      const pick: PickRecord = {
        path: r.path!,
        start: 0,
        end: Number(((c.endMs - c.startMs) / 1000).toFixed(1)),
        ...(header ? { hook: header } : {}),
        ...(c.description ? { description: c.description } : {}),
        ...(c.score !== undefined ? { score: c.score } : {}),
        why: describe(c),
        ...(excerpt ? { excerpt } : {}),
        method: c.triggers.some((t) => t.kind === "ai") ? "AI (Claude), live" : "live phrase",
      };
      await deps
        .record({ watchId: `live:${videoId}`, videoId, url: opts.url, title: info.title, channel: info.channel ?? info.uploader, clip: r.path!, note, pick })
        .catch((e) => warn(`Couldn't write the inbox item: ${errMsg(e)}`));
      emit({ type: "clip", at: finishedAt, message: `Clip ready: ${r.path} (${describe(c)}; ${delaySec}s after it was said)`, path: r.path!, spokenAt, delaySec });
    } catch (e) {
      c.state = "failed";
      failedClips++;
      const why = streamOver ? `the stream ended before the clip could be cut (${errMsg(e)})` : errMsg(e);
      warn(`A clip failed: ${why}`);
      emit({ type: "clip_failed", at: deps.now(), message: `Clip failed: ${why}` });
    }
  };

  const dispatch = (flush: boolean) => {
    const waitingEnds = flush ? new Map(planner.clips.filter((c) => c.state === "waiting").map((c) => [c, c.endMs])) : undefined;
    for (const c of planner.takeReady(edgeMs, AIRED_MARGIN_MS, flush)) {
      const p = cut(c).finally(() => inflight.delete(p));
      inflight.add(p);
    }
    // Say so when the end of the stream cost a clip some of its length, or all of it.
    for (const [c, end] of waitingEnds ?? []) {
      if (c.state === "failed") {
        failedClips++;
        const why = "the stream ended before enough of it had aired to cut";
        warn(`A clip failed: ${why} (${describe(c)})`);
        emit({ type: "clip_failed", at: deps.now(), message: `Clip failed (${describe(c)}): ${why}` });
      } else if (c.endMs < end) warn(`A clip was shortened by ${Math.round((end - c.endMs) / 1000)}s because the stream stopped before its end aired (${describe(c)}).`);
    }
  };

  const plan = (out: PlanOutcome, kind: "phrase" | "ai", label: string, spokenAt: number) => {
    if (out.kind === "skipped") {
      if (!out.quiet) emit({ type: "skipped", at: deps.now(), message: `Skipped ${label}: ${out.reason}.` });
      return;
    }
    triggers++;
    const c = out.clip;
    emit({
      type: "trigger",
      at: deps.now(),
      message: `${out.kind === "merged" ? "Merged" : "Trigger"}: ${label} at ${clock12(spokenAt)}; clip ${clock12(c.startMs)} to ${clock12(c.endMs)}.`,
      kind,
      merged: out.kind === "merged",
      spokenAt,
      startMs: c.startMs,
      endMs: c.endMs,
    });
  };

  async function readPlaylist(): Promise<HlsSegment[] | "ended"> {
    for (let attempt = 0; ; attempt++) {
      try {
        return clock.stamp(await bounded((signal) => deps.fetchPlaylist(fmt.url, signal), FETCH_LIMIT_MS, "The playlist request"));
      } catch (e) {
        if (attempt === 0 && /HTTP (403|404|410)\b/.test(errMsg(e))) {
          // The stream's URLs expire: ask again. A stream that is over must not replace the cached
          // metadata (the cutter refuses wall-clock times once it says "not live"), so only live metadata is adopted.
          const fresh = await bounded((signal) => deps.peekInfo(opts.url, signal), PEEK_LIMIT_MS, "The metadata lookup");
          if (!isLive(fresh)) return "ended";
          deps.adoptInfo(opts.url, fresh);
          info = fresh;
          fmt = pickListenFormat(info);
          continue;
        }
        throw e;
      }
    }
  }

  async function listen(playlist: HlsSegment[]): Promise<void> {
    let fresh: HlsSegment[];
    if (lastSeq === undefined) {
      fresh = [];
      let acc = 0;
      for (let i = playlist.length - 1; i >= 0 && acc < FIRST_PASS_SEC; i--) {
        fresh.unshift(playlist[i]);
        acc += playlist[i].dur;
      }
    } else fresh = playlist.filter((s) => s.seq > lastSeq!);
    if (!fresh.length) return;
    let skipped = 0;
    while (fresh.length > 1 && fresh.reduce((n, s) => n + s.dur, 0) > MAX_PASS_SEC) {
      skipped += fresh.shift()!.dur;
    }
    if (skipped) warn(`Fell behind: skipped about ${Math.round(skipped)}s of audio that was not transcribed.`);
    const context = lastSeq === undefined ? [] : playlist.filter((s) => s.seq >= fresh[0].seq - CONTEXT_SEGMENTS && s.seq < fresh[0].seq);
    const window = [...context, ...fresh];
    const rel = await bounded((signal) => deps.transcribe(window, signal), TRANSCRIBE_LIMIT_MS, "Transcription");
    const base = window[0].pdt!;
    const windowEnd = segEnd(window[window.length - 1]);
    lastSeq = fresh[fresh.length - 1].seq;
    originMs ??= base;
    heardSec += fresh.reduce((n, s) => n + s.dur, 0);
    const firstNew = roll.nextId;
    roll.add(rel.map((w) => ({ start: base + w.start * 1000, end: base + w.end * 1000, text: w.text })), windowEnd);
    for (const hit of findPhrases(roll.words, phrases, firstNew))
      plan(planner.addPhrase(hit.phrase.text, hit.startMs, { startId: hit.startId, endId: hit.endId }), "phrase", `"${hit.phrase.text}"`, hit.startMs);
  }

  async function askAI(): Promise<void> {
    aiBusy = true;
    try {
      const newest = roll.words[roll.words.length - 1];
      if (!newest || originMs === undefined) return;
      const words = roll.words.filter((w) => w.start >= newest.end - AI_WINDOW_MS);
      if (words.length < 40) return;
      const segs = linesToSegments(groupLines(words), originMs);
      const picks = await deps.pickAI(info.title, segs, (newest.end - originMs) / 1000, 2, 30, aiAbort.signal);
      // Stopping: whatever the picker says now must not plan anything.
      if (phase !== "listening" || aiAbort.signal.aborted) return;
      aiFailures = 0;
      const usable = picks.moments.filter((m) => originMs! + m.end * 1000 <= newest.end - AI_EDGE_MS);
      aiMoments.push(...usable);
      emit({
        type: "ai",
        at: deps.now(),
        found: usable.length,
        message: `AI read the last ${Math.round((newest.end - words[0].start) / 1000)}s: ${usable.length ? `${usable.length} strong moment${usable.length > 1 ? "s" : ""}` : "nothing worth clipping"}.`,
      });
    } catch (e) {
      // A look cancelled because the follow is ending is not a failure.
      if (aiAbort.signal.aborted) return;
      if (++aiFailures >= 3) {
        ai = false;
        warn(`AI spotting is off after repeated failures (${errMsg(e)}). Still listening for phrases.`);
      } else warn(`AI spotting failed this time: ${errMsg(e)}`);
    } finally {
      aiBusy = false;
    }
  }

  const loop = async (): Promise<void> => {
    emit({
      type: "started",
      at: startedAtMs,
      message: `Following "${info.title}" for ${minutes} min, listening ${fmt.audioOnly ? "to its audio" : "to its smallest video rendition"}${phrases.length ? ` for ${phrases.map((p) => `"${p.text}"`).join(", ")}` : ""}${ai ? `${phrases.length ? " and" : ""} for strong moments (AI)` : ""}.`,
    });
    let failures = 0;
    /** Set once per stall, so a lookup that keeps failing is reported once, not on every turn. */
    let stallWarned = false;
    while (true) {
      const t0 = deps.now();
      if (phase === "listening") {
        if (stopRequested) finish("stopped");
        else if (t0 >= deadline) finish("time is up");
        else if (planner.full) finish("reached the clip limit");
        if (stopReason) {
          phase = "draining";
          drainStart = t0;
        }
      }
      // Draining: nothing waiting means nothing left to read for, and a deadline that has passed must not be overrun by another read.
      if (phase === "draining") {
        if (planner.waiting === 0) break;
        if (deps.now() - drainStart >= DRAIN_MAX_MS) {
          dispatch(true);
          break;
        }
      }
      try {
        const playlist = await readPlaylist();
        let ended = playlist === "ended";
        if (ended) streamOver = true;
        if (playlist !== "ended") {
          const last = playlist[playlist.length - 1];
          edgeMs = segEnd(last);
          edgeAt = deps.now();
          const still = stall.seen(last.seq, edgeAt);
          if (still < STALL_CHECK_MS) stallWarned = false;
          else {
            // Look at the stream's metadata without replacing the cached copy, which the cutter reads. A stall
            // that has lasted long enough ends the stream whatever the metadata says, so it is not asked.
            // The lookup gets at most the time left until the stall reaches STALL_END_MS (at least a second), so a lookup
            // that hangs cannot push the end of a frozen stream past that rule.
            const fresh =
              still >= STALL_END_MS
                ? undefined
                : await bounded((signal) => deps.peekInfo(opts.url, signal), Math.max(1000, Math.min(PEEK_LIMIT_MS, STALL_END_MS - still)), "The metadata lookup").catch((e) => {
                    if (e instanceof Interrupted) throw e;
                    if (!stallWarned) {
                      stallWarned = true;
                      warn(`Could not check whether the stream is still live: ${errMsg(e)}`);
                    }
                    return undefined;
                  });
            if ((fresh && !isLive(fresh)) || still >= STALL_END_MS) {
              // The stream is over. Cut what is waiting now, while the cached metadata still says live.
              ended = true;
              streamOver = true;
              aiAbort.abort();
              if (planner.waiting) {
                deps.adoptInfo(opts.url, info);
                dispatch(true);
                await waitForCuts();
              }
            } else if (fresh) {
              // Only a stall: the stream is still live. Keep listening.
              deps.adoptInfo(opts.url, fresh);
              info = fresh;
            }
          }
          if (!ended && phase === "listening") await listen(playlist);
        }
        if (phase === "listening") {
          if (aiMoments.length) {
            for (const m of aiMoments.splice(0)) {
              const startMs = originMs! + m.start * 1000;
              const endMs = originMs! + m.end * 1000;
              const out = planner.addMoment({ startMs, endMs, hook: m.hook, description: m.description, fixes: m.fixes, score: m.score });
              plan(out, "ai", `AI pick${m.hook ? ` "${m.hook}"` : ""}`, startMs);
            }
          }
          if (ai && !aiBusy && !aiAbort.signal.aborted && deps.now() >= nextAiAt && originMs !== undefined) {
            nextAiAt = deps.now() + aiEverySec * 1000;
            const run = askAI().finally(() => {
              if (aiRun === run) aiRun = undefined;
            });
            aiRun = run;
          }
          if (deps.now() - lastHeardEventAt >= 60_000) {
            lastHeardEventAt = deps.now();
            emit({ type: "heard", at: lastHeardEventAt, message: `Heard ${formatTime(heardSec)} so far. Last: ${lastLine() ?? "(nothing yet)"}`, heardSec: Math.round(heardSec), lastLine: lastLine() });
          }
        }
        if (ended) {
          finish("the stream ended");
          // The cutter reads the cached metadata: keep it describing the stream as live while the last clips are cut.
          if (planner.waiting) deps.adoptInfo(opts.url, info);
          dispatch(true);
          break;
        }
        dispatch(false);
        failures = 0;
      } catch (e) {
        // A stop request cut a read short: not a failure. Go to the top, which starts the draining.
        if (e instanceof Interrupted) continue;
        const msg = errMsg(e);
        if (msg === WHISPER_MISSING) {
          finish(`error: ${msg}`);
          break;
        }
        if (++failures >= MAX_FAILURES) {
          finish(`error: ${msg}`);
          dispatch(true);
          break;
        }
        warn(`Trouble reading the stream (will retry): ${msg}`);
      }
      if (phase === "draining") {
        if (planner.waiting === 0) break;
        if (deps.now() - drainStart >= DRAIN_MAX_MS) {
          dispatch(true);
          break;
        }
      }
      const wait = Math.max(1000, (phase === "draining" ? 3 : pollSec) * 1000 - (deps.now() - t0));
      const ac = new AbortController();
      wake = () => ac.abort();
      await deps.sleep(wait, ac.signal);
      wake = undefined;
    }
    // The AI look was cancelled when the follow left the listening phase; wait for it to settle so stop() never returns while it runs.
    aiAbort.abort();
    await aiRun;
    await waitForCuts();
    phase = "stopped";
    emit({ type: "stopped", at: deps.now(), message: `Stopped: ${stopReason}.`, reason: stopReason ?? "stopped" });
  };

  const done = loop()
    .catch((e) => {
      finish(`error: ${errMsg(e)}`);
      phase = "stopped";
      emit({ type: "stopped", at: deps.now(), message: `Stopped: ${stopReason}.`, reason: stopReason! });
    })
    .then(() => undefined);

  const handle: FollowHandle = {
    id,
    stop: () => {
      stopRequested = true;
      stopAbort.abort();
      wake?.();
      return done;
    },
    status,
    done,
    cuts: () => Promise.all([...inflight]),
  };
  follows.set(id, handle);
  for (const [k, f] of follows) if (follows.size > 20 && f.status().state === "stopped") follows.delete(k);
  return handle;
}

// ---------- CLI ----------

/** "3m", "90s", "2h", "45" (minutes) -> minutes. */
export function parseDuration(s: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h)?\s*$/i.exec(s);
  if (!m) throw new Error(`Invalid duration "${s}". Use e.g. 90s, 30m, 2h.`);
  const n = Number(m[1]);
  return (m[2]?.toLowerCase() === "s" ? n / 60 : m[2]?.toLowerCase() === "h" ? n * 60 : n);
}

/** The value of a repeatable CLI flag (repeats are joined by the parser with a newline), as a list of phrases. */
export function phrasesFromFlag(v: string | true | undefined): string[] {
  return typeof v === "string" ? parsePhrases(v).map((p) => p.text) : [];
}

export function followOptionsFromFlags(pos: string[], flags: Record<string, string | true>, outDir: string): FollowOptions {
  const url = pos[0];
  if (!url) throw new Error('usage: clipsfarm live <url> --when "phrase" [--when "another"] [--ai] [--for 60m] [--before 20] [--after 10] [--title "…"] [--plain] [--out dir]');
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const num = (k: string) => {
    const v = str(k);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`--${k} must be a number; got "${v}"`);
    return n;
  };
  return {
    url,
    phrases: phrasesFromFlag(flags.when),
    ai: flags.ai === true,
    minutes: str("for") !== undefined ? parseDuration(str("for")!) : undefined,
    before: num("before"),
    after: num("after"),
    title: str("title"),
    style: flags.plain ? "plain" : undefined,
    outDir,
    cooldownSec: num("cooldown"),
    maxClips: num("max-clips"),
  };
}

/**
 * `clipsfarm live`: runs a follow in the foreground, one line per event. Ctrl+C finishes clips already triggered; a second
 * one, SIGTERM and SIGHUP end the command and every program it is running. Exit code 1 when clips were due and none was made.
 */
export async function liveCommand(pos: string[], flags: Record<string, string | true>, outDir: string): Promise<void> {
  const opts = followOptionsFromFlags(pos, flags, outDir);
  const out = (s: string) => console.log(`${clock12(Date.now())}  ${s}`);
  let handle: FollowHandle | undefined;
  let quitting: Promise<void> | undefined;
  const quit = (code: number) => (quitting ??= killChildren().then(() => process.exit(code)));
  shieldChildren();
  let interrupted = false;
  process.on("SIGINT", () => {
    if (interrupted || !handle) return void quit(130); // still looking the stream up: there is nothing to finish
    interrupted = true;
    out("Stopping: finishing clips already triggered (Ctrl+C again to quit now).");
    void handle.stop();
  });
  process.on("SIGTERM", () => void quit(143));
  process.on("SIGHUP", () => void quit(129));
  try {
    handle = await followLive({
      ...opts,
      onEvent: (e) => {
        const mark = { started: "●", heard: "…", trigger: "★", skipped: "–", ai: "✦", clip: "✓", clip_failed: "✗", warning: "⚠", stopped: "■" }[e.type];
        out(`${mark} ${e.message}`);
      },
    });
  } catch (e) {
    await (quitting ?? killChildren());
    throw e;
  }
  // Whoever reads our output is gone (`| tee` ends on the same Ctrl+C). Unhandled, the next line printed would crash us with clips unfinished.
  process.stdout.on("error", () => void handle?.stop());
  process.stderr.on("error", () => {}); // warnings go there, and may find nobody either
  await handle.done;
  const { pending } = handle.status();
  if (pending) out(`Waiting for ${pending} clip${pending === 1 ? "" : "s"} still being cut (Ctrl+C to quit now).`);
  await Promise.race([handle.cuts(), realDeps.sleep(EXIT_WAIT_MAX_MS)]);
  await quitting; // a signal is ending the command: clips that failed because of it are not a result
  const stuck = handle.status().pending;
  if (stuck) out(`Gave up on ${stuck} clip${stuck === 1 ? "" : "s"} that never finished.`);
  await killChildren();
  const s = handle.status();
  out(`${s.clips.length} clip${s.clips.length === 1 ? "" : "s"} made${s.clips.length ? `:\n${s.clips.map((c) => `  ${c}`).join("\n")}` : "."}`);
  await exitWhenPrinted(s.reason?.startsWith("error") || (s.triggers > 0 && !s.clips.length) ? 1 : undefined);
}

// ---------- MCP ----------

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const json = (data: unknown) => text(JSON.stringify(data, null, 2));
const fail = (e: unknown) => ({ content: [{ type: "text" as const, text: `Error: ${errMsg(e)}` }], isError: true });

export function registerLiveTools(server: McpServer, defaultOutDir: string): void {
  server.registerTool(
    "get_live_transcript",
    {
      description:
        "Read what was just said on a YouTube stream that is live NOW (get_transcript can't: live streams have no captions). Transcribes the last `seconds` locally with whisper.cpp (needs `clipsfarm setup`; takes roughly 10-20% of the audio's length). Returns lines `[-1:32] text`: offsets back from the live edge, which you can pass straight to create_clips as start/end (e.g. start \"-1:32\", end \"-1:10\"). The edge keeps moving in real time, so cut soon after reading. To clip automatically as things are said, use follow_live.",
      inputSchema: {
        url: z.string().describe("URL of a stream that is live now"),
        seconds: z.number().optional().describe("How far back to read, default 120, max 600"),
      },
    },
    async ({ url, seconds }) => {
      try {
        const n = Math.min(600, Math.max(10, seconds ?? 120));
        return text(formatLiveLines(await transcribeLiveWindow(url, n)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "follow_live",
    {
      description:
        "Follow a stream that is live now and clip it by itself: it keeps a rolling local whisper transcript and, whenever one of your phrases is said, cuts a clip from `before` seconds earlier to `after` seconds later (viral 9:16 by default). With ai: true it also asks the local Claude Code CLI for strong moments every 2 min. Returns an id at once; the follow runs in the background INSIDE this MCP server, so it stops when the server exits (or after `minutes`, when the stream ends, or at 20 clips). Finished clips land in the inbox: call get_inbox with watchId \"live:<videoId>\"; list_follows shows progress, stop_follow ends it. Needs whisper.cpp (`clipsfarm setup`). Give at least one phrase or ai: true.",
      inputSchema: {
        url: z.string().describe("URL of a stream that is live now"),
        phrases: z.array(z.string()).optional().describe('Phrases to clip on, e.g. ["breaking news", "let me be clear"]. Matched on whole words, ignoring case and punctuation; long words may be off by a letter.'),
        ai: z.boolean().optional().describe("Also clip strong moments the AI picker finds (uses the user's Claude Code account). Default false."),
        minutes: z.number().optional().describe("How long to follow, default 60, max 720"),
        before: z.number().optional().describe("Seconds before the phrase to include, default 20"),
        after: z.number().optional().describe("Seconds after the phrase to include, default 10"),
        title: z.string().optional().describe("Header text for every clip. Default: the sentence the phrase was said in (AI clips: the picker's hook)."),
        style: z.enum(["viral", "plain"]).optional().describe('"viral" (default) or "plain"'),
        outDir: z.string().optional(),
      },
    },
    async ({ outDir, ...rest }) => {
      try {
        const h = await followLive({ ...rest, outDir: outDir ?? defaultOutDir });
        const s = h.status();
        return json({ id: h.id, title: s.title, following: true, next: "Clips land in the inbox (get_inbox, watchId \"live:" + s.videoId + "\"). Use list_follows for progress and stop_follow to end it." });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_follows",
    {
      description: "Status of every live follow started in this session: running or why it stopped, seconds heard, the last transcript line, triggers seen, clips made (paths) and warnings.",
      inputSchema: {},
    },
    async () => json(listFollows()),
  );

  server.registerTool(
    "stop_follow",
    {
      description: "Stop a live follow by id. It stops listening and finishes clips it already triggered in the background, which then land in the inbox.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const h = getFollow(id);
      if (!h) return fail(new Error(`No follow "${id}". Use list_follows.`));
      void h.stop();
      return json({ stopping: true, status: h.status() });
    },
  );
}
