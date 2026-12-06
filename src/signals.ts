/**
 * Audience signals: what viewers already flagged in a video.
 *
 * Three free sources, all read through yt-dlp:
 *  - comments that carry a timestamp ("12:34 this part killed me")
 *  - bursts of live-chat messages, for videos that were live streams
 *  - YouTube's "most replayed" curve (already in the video's metadata)
 *
 * They become short, scored leads (`Signal`) that an agent, or the AI picker in
 * watches, can use to decide where to look. They are leads, not verdicts: the
 * picker still reads the transcript there and judges it.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatTime, getRawInfo, limiter, withRetry, ytdlp, type RawInfo } from "./core.js";

export type SignalKind = "comments" | "chat" | "replays";

export interface Signal {
  /** Seconds into the video where the moment worth looking at begins. */
  start: number;
  end: number;
  /** 0..1. A moment two sources agree on always outranks one backed by a single source. */
  strength: number;
  kinds: SignalKind[];
  /** Start (seconds) of the busiest 10-second slot of the chat, when chat is one of the sources. */
  peak?: number;
  /** One line saying why, e.g. `12 comments point here; top (1.2k likes): "this part killed me"`. */
  evidence: string;
}

export interface SignalSources {
  /** Comments fetched. */
  comments: number;
  /** Fetched comments that point at a time in the video. */
  timestamped: number;
  /** Chat messages read; absent when the video had no chat replay to read. */
  chatMessages?: number;
  /** Whether the video has a "most replayed" curve. */
  replays: boolean;
}

export interface AudienceSignals {
  signals: Signal[];
  sources: SignalSources;
  warnings: string[];
}

/** Runs yt-dlp and returns stdout. Tests inject a fake; the default goes through `ytdlp()` in core.ts. */
export type YtdlpRunner = (args: string[], timeoutMs?: number) => Promise<string>;

export interface SignalOptions {
  /** Top-level comments to fetch. Default 300. */
  maxComments?: number;
  /** For tests: yt-dlp runner (skips the process cache). */
  run?: YtdlpRunner;
  /** For tests: the video's metadata (skips the fetch). */
  info?: RawInfo;
}

export const DEFAULT_MAX_COMMENTS = 300;
/** Hard limit on the live-chat download. */
export const CHAT_TIMEOUT_MS = 90_000;
/** Hard limit on the comments request; shorter than the 2 minutes `fetchSignals` waits. */
export const COMMENTS_TIMEOUT_MS = 100_000;
/** Chat replays of videos longer than this are not downloaded. */
export const CHAT_MAX_DURATION_SEC = 4 * 3600;
export const MAX_SIGNALS = 12;

const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

// ---------- timestamped comments ----------

export interface Comment {
  text: string;
  likes: number;
}

export interface Mention {
  /** Seconds into the video. */
  t: number;
  weight: number;
  likes: number;
  /** The comment's text with its timestamps removed. */
  quote: string;
}

/** m:ss, mm:ss or h:mm:ss. Not part of a longer number, and not a clock time like "3:30pm". */
const TIMESTAMP = /(?<![\d:.])(\d{1,3}:\d{2}(?::\d{2})?)(?![\d.]|:\d|\s?[ap]\.?m\b)/gi;

function stampToSeconds(raw: string): number | undefined {
  const parts = raw.split(":").map(Number);
  const sec = parts[parts.length - 1];
  if (sec > 59) return undefined;
  if (parts.length === 3) {
    if (parts[1] > 59) return undefined;
    return parts[0] * 3600 + parts[1] * 60 + sec;
  }
  return parts[0] * 60 + sec;
}

/** Timestamp strings in a comment, with the seconds each one means (invalid ones like 1:75 are skipped). */
export function findTimestamps(text: string): { raw: string; seconds: number }[] {
  const out: { raw: string; seconds: number }[] = [];
  for (const m of text.matchAll(TIMESTAMP)) {
    const seconds = stampToSeconds(m[1]);
    if (seconds !== undefined) out.push({ raw: m[0], seconds });
  }
  return out;
}

/** Comments with four or more timestamps are chapter lists, not reactions. */
export const CHAPTER_LIST_MIN = 4;

/** A comment's remaining words once its timestamps are gone: no leading dashes, one line, about 80 characters. */
export function quoteOf(text: string, max = 80): string {
  const cleaned = text
    .replace(TIMESTAMP, " ")
    .replace(/["“”]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—:;,.|>@()[\]]+|[\s\-–—:;|([]+$/g, "")
    .trim();
  if (cleaned.length <= max) return cleaned;
  return cleaned.slice(0, max - 1).replace(/\s+\S*$/, "").replace(/[\s,;:.-]+$/, "") + "…";
}

/** Each in-range timestamp in the comments, as a weighted mention. Chapter lists and out-of-range times are dropped. */
export function commentMentions(comments: Comment[], duration: number): { mentions: Mention[]; timestamped: number } {
  const mentions: Mention[] = [];
  let timestamped = 0;
  for (const c of comments) {
    const stamps = findTimestamps(c.text);
    if (!stamps.length || stamps.length >= CHAPTER_LIST_MIN) continue;
    const inRange = stamps.filter((s) => s.seconds < duration);
    if (!inRange.length) continue;
    timestamped++;
    const likes = Math.max(0, c.likes || 0);
    const weight = 1 + Math.log10(1 + likes);
    const quote = quoteOf(c.text);
    for (const s of inRange) mentions.push({ t: s.seconds, weight, likes, quote });
  }
  return { mentions, timestamped };
}

/** Mentions further apart than this are different moments. */
export const CLUSTER_GAP_SEC = 12;
/** A cluster never stretches beyond this, so a chain of nearby mentions can't swallow a whole scene. */
const CLUSTER_MAX_SPAN_SEC = 45;

interface Lead {
  start: number;
  end: number;
  kind: SignalKind;
  /** 0..1 within its own source. */
  score: number;
  evidence: string;
  /** Chat leads: start (seconds) of the busiest 10-second slot. */
  peak?: number;
}

export const likesText = (n: number) => (n >= 1000 ? `${(Math.round(n / 100) / 10).toString().replace(/\.0$/, "")}k` : String(n));

/** Clusters mentions that fall within 12 s of each other into leads that start 3 s before the first mention. */
export function clusterMentions(mentions: Mention[], duration: number): Lead[] {
  const sorted = [...mentions].sort((a, b) => a.t - b.t);
  const clusters: Mention[][] = [];
  for (const m of sorted) {
    const cur = clusters[clusters.length - 1];
    if (cur && m.t - cur[cur.length - 1].t <= CLUSTER_GAP_SEC && m.t - cur[0].t <= CLUSTER_MAX_SPAN_SEC) cur.push(m);
    else clusters.push([m]);
  }
  return clusters.map((c) => {
    const first = c[0].t;
    const last = c[c.length - 1].t;
    const raw = c.reduce((sum, m) => sum + m.weight, 0);
    // The top comment is the most liked one that has words left once its timestamp is removed.
    const top = c.filter((m) => m.quote).sort((a, b) => b.likes - a.likes)[0];
    const likes = top ? ` (${likesText(top.likes)} like${top.likes === 1 ? "" : "s"})` : "";
    const evidence = `${c.length} comment${c.length === 1 ? "" : "s"} point${c.length === 1 ? "s" : ""} here${top ? `; top${likes}: "${top.quote}"` : ""}`;
    return {
      start: Math.max(0, first - 3),
      end: Math.min(duration, Math.max(first + 30, last + 15)),
      kind: "comments" as const,
      score: 1 - Math.exp(-raw / 6),
      evidence,
    };
  });
}

/** The comment list from yt-dlp's info JSON; anything unreadable is simply no comments. */
export function parseComments(json: string): Comment[] {
  try {
    const raw = (JSON.parse(json) as { comments?: { text?: unknown; like_count?: unknown }[] | null }).comments;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((c) => c && typeof c.text === "string")
      .map((c) => ({ text: c.text as string, likes: typeof c.like_count === "number" ? c.like_count : 0 }));
  } catch {
    return [];
  }
}

// ---------- live chat ----------

export const CHAT_BUCKET_SEC = 10;
const CHAT_MIN_RATIO = 3;
const CHAT_MIN_MESSAGES = 8;
/** A chat lead longer than this says where it peaks. */
const LONG_LEAD_SEC = 60;

/**
 * Offsets (seconds into the video) of the chat messages in a yt-dlp `live_chat`
 * file: one JSON object per line, each holding the actions YouTube replays at
 * `videoOffsetTimeMsec`. Only real messages count (text and paid messages),
 * not joins, pins or banners. Lines that don't parse are skipped.
 */
export function parseChatOffsets(jsonLines: string): number[] {
  const offsets: number[] = [];
  for (const line of jsonLines.split("\n")) {
    if (!line.trim()) continue;
    let obj: { replayChatItemAction?: { actions?: unknown[]; videoOffsetTimeMsec?: unknown }; videoOffsetTimeMsec?: unknown };
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const action = obj.replayChatItemAction;
    const ms = Number(action?.videoOffsetTimeMsec ?? obj.videoOffsetTimeMsec);
    if (!Number.isFinite(ms)) continue;
    for (const a of action?.actions ?? []) {
      const item = (a as { addChatItemAction?: { item?: Record<string, unknown> } })?.addChatItemAction?.item;
      if (item && ("liveChatTextMessageRenderer" in item || "liveChatPaidMessageRenderer" in item)) offsets.push(ms / 1000);
    }
  }
  return offsets;
}

/**
 * Buckets chat messages into 10-second slots and returns the bursts: slots with
 * at least 3 times the median slot (among slots that had any chat) and at least
 * 8 messages. Burst slots at most 2 apart join into one lead. Chat reacts after
 * the moment, so a lead runs from 20 s before its first slot to 5 s after the
 * start of its last.
 */
export function chatBursts(offsets: number[], duration: number): Lead[] {
  if (!offsets.length) return [];
  const counts = new Map<number, number>();
  for (const t of offsets) {
    if (t < 0 || t > duration) continue;
    const b = Math.floor(t / CHAT_BUCKET_SEC);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const sorted = [...counts.values()].sort((a, b) => a - b);
  if (!sorted.length) return [];
  const median = sorted[Math.floor(sorted.length / 2)];
  const hot = [...counts.entries()]
    .filter(([, n]) => n >= CHAT_MIN_MESSAGES && n >= CHAT_MIN_RATIO * median)
    .sort((a, b) => a[0] - b[0]);
  const groups: [number, number][][] = [];
  for (const h of hot) {
    const cur = groups[groups.length - 1];
    // Slots up to 2 apart join: their windows would overlap anyway (20 s look-back).
    if (cur && h[0] - cur[cur.length - 1][0] <= 2) cur.push(h);
    else groups.push([h]);
  }
  return groups.map((g) => {
    const peak = Math.max(...g.map(([, n]) => n));
    const ratio = peak / Math.max(1, median);
    const start = Math.max(0, g[0][0] * CHAT_BUCKET_SEC - 20);
    const end = Math.min(duration, g[g.length - 1][0] * CHAT_BUCKET_SEC + 5);
    // Chained bursts (a countdown, a long event) make a long lead: say where the chat was busiest.
    const peakAt = g.find(([, n]) => n === peak)![0] * CHAT_BUCKET_SEC;
    return {
      start,
      end,
      kind: "chat" as const,
      score: clamp01(1 - Math.exp(-(ratio - 2) / 3)),
      evidence: `chat ran at ${round1(ratio)}x its usual rate${end - start > LONG_LEAD_SEC ? `, busiest at ${formatTime(peakAt)}` : ""}`,
      peak: peakAt,
    };
  });
}

// ---------- most replayed ----------

/** Peaks of the "most replayed" curve as 30-second leads that end just after the peak. */
export async function replayLeads(info: RawInfo): Promise<Lead[]> {
  const duration = info.duration ?? 0;
  if (!info.heatmap?.length || !duration) return [];
  const { pickMoments } = await import("./watch.js"); // watch.ts imports this module, so load it lazily
  return pickMoments(info.heatmap, duration, MAX_SIGNALS, 30).map((p) => ({
    start: p.start,
    end: p.end,
    kind: "replays" as const,
    score: clamp01(p.score),
    evidence: "one of the most replayed parts",
  }));
}

// ---------- combining ----------

const KIND_ORDER: SignalKind[] = ["comments", "chat", "replays"];
/** Replays say less than a person typing about the moment. */
const KIND_WEIGHT: Record<SignalKind, number> = { comments: 1, chat: 1, replays: 0.7 };

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && a.end > b.start;

/**
 * Merges leads that overlap and come from different sources into one signal,
 * scores them and keeps the strongest 12 in time order.
 *
 * Strength is absolute, not relative to the video: one source alone gives at
 * most 0.55, two sources 0.6 to 0.9, all three 0.9 to 1. So a moment two
 * sources agree on always outranks any single-source one.
 */
export function combineLeads(leads: Lead[], limit = MAX_SIGNALS): Signal[] {
  const groups: { start: number; end: number; parts: Map<SignalKind, Lead> }[] = [];
  for (const l of [...leads].sort((a, b) => a.start - b.start || b.score - a.score)) {
    const home = groups.find((g) => !g.parts.has(l.kind) && overlaps(g, l));
    if (home) {
      home.parts.set(l.kind, l);
      home.start = Math.min(home.start, l.start);
      home.end = Math.max(home.end, l.end);
    } else groups.push({ start: l.start, end: l.end, parts: new Map([[l.kind, l]]) });
  }
  const signals = groups.map((g): Signal => {
    const kinds = KIND_ORDER.filter((k) => g.parts.has(k));
    // Noisy-or of the sources' weighted scores: more agreeing sources only ever raise it.
    const q = 1 - kinds.reduce((rest, k) => rest * (1 - clamp01(KIND_WEIGHT[k] * g.parts.get(k)!.score)), 1);
    const strength = kinds.length === 1 ? 0.55 * q : kinds.length === 2 ? 0.6 + 0.3 * q : 0.9 + 0.1 * q;
    const peak = g.parts.get("chat")?.peak;
    return {
      start: Math.round(g.start),
      end: Math.round(g.end),
      strength: Math.round(strength * 100) / 100,
      kinds,
      ...(peak !== undefined ? { peak } : {}),
      evidence: kinds.map((k) => g.parts.get(k)!.evidence).join("; "),
    };
  });
  return signals
    .sort((a, b) => b.strength - a.strength || a.start - b.start)
    .slice(0, limit)
    .sort((a, b) => a.start - b.start);
}

// ---------- collecting ----------

const defaultRun: YtdlpRunner = (args, timeoutMs) => ytdlp(args, timeoutMs);

/** The top comments, or undefined when the request timed out (the process is killed, so it frees its slot). */
async function fetchComments(url: string, maxComments: number, run: YtdlpRunner, warnings: string[]): Promise<Comment[] | undefined> {
  const n = Math.max(1, Math.floor(maxComments));
  const out = await limiter.run(() =>
    // A timeout is not retried: it would only burn another 100 s.
    withRetry(async () => {
      try {
        return await run(
          [
            "--skip-download", "--no-playlist", "--no-warnings", "--write-comments", "-J",
            "--extractor-args", `youtube:comment_sort=top;max_comments=${n},${n},0,0`,
            url,
          ],
          COMMENTS_TIMEOUT_MS,
        );
      } catch (e) {
        if ((e as { timedOut?: boolean }).timedOut) return undefined;
        throw e;
      }
    }),
  );
  if (out === undefined) {
    warnings.push(`Comments request did not finish in ${COMMENTS_TIMEOUT_MS / 1000}s; skipped comments.`);
    return undefined;
  }
  return parseComments(out);
}

/** The chat replay's message offsets, or undefined when the download timed out or left no chat file. */
async function fetchChat(url: string, run: YtdlpRunner, warnings: string[]): Promise<number[] | undefined> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-chat-"));
  try {
    const status = await limiter.run(() =>
      // A timeout is not retried: it would only burn another 90 s.
      withRetry(async () => {
        try {
          await run(
            [
              "--skip-download", "--no-playlist", "--no-warnings", "--write-subs", "--sub-langs", "live_chat",
              "-o", path.join(dir, "%(id)s.%(ext)s"), url,
            ],
            CHAT_TIMEOUT_MS,
          );
          return "done" as const;
        } catch (e) {
          if ((e as { timedOut?: boolean }).timedOut) return "timeout" as const;
          throw e;
        }
      }),
    );
    if (status === "timeout") {
      warnings.push(`Live chat download did not finish in ${CHAT_TIMEOUT_MS / 1000}s; skipped chat.`);
      return undefined;
    }
    const file = (await readdir(dir)).find((f) => f.endsWith(".live_chat.json"));
    if (!file) return undefined; // no chat replay for this stream: nothing to report
    return parseChatOffsets(await readFile(path.join(dir, file), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function collect(url: string, opts: SignalOptions): Promise<AudienceSignals> {
  const run = opts.run ?? defaultRun;
  const info = opts.info ?? (await getRawInfo(url));
  const warnings: string[] = [];
  const sources: SignalSources = { comments: 0, timestamped: 0, replays: !!info.heatmap?.length };
  const duration = info.duration ?? 0;
  // Nothing to point at in a stream that is still running (or has no known length).
  if (info.is_live || info.live_status === "is_upcoming" || !duration) return { signals: [], sources, warnings };

  const wasLive = info.was_live === true || info.live_status === "was_live" || info.live_status === "post_live";

  const commentLeads = async (): Promise<Lead[]> => {
    try {
      const comments = await fetchComments(url, opts.maxComments ?? DEFAULT_MAX_COMMENTS, run, warnings);
      if (!comments) return [];
      const { mentions, timestamped } = commentMentions(comments, duration);
      sources.comments = comments.length;
      sources.timestamped = timestamped;
      return clusterMentions(mentions, duration);
    } catch (e) {
      warnings.push(`Comments unavailable: ${(e as Error).message}`);
      return [];
    }
  };
  const chatLeads = async (): Promise<Lead[]> => {
    if (!wasLive || duration > CHAT_MAX_DURATION_SEC) return [];
    try {
      const offsets = await fetchChat(url, run, warnings);
      if (!offsets) return [];
      sources.chatMessages = offsets.length;
      return chatBursts(offsets, duration);
    } catch (e) {
      warnings.push(`Live chat unavailable: ${(e as Error).message}`);
      return [];
    }
  };
  const [comments, chat, replays] = await Promise.all([commentLeads(), chatLeads(), replayLeads(info).catch(() => [] as Lead[])]);
  return { signals: combineLeads([...comments, ...chat, ...replays]), sources, warnings };
}

const cache = new Map<string, Promise<AudienceSignals>>();

/**
 * Everything viewers flagged in a video, strongest 12 in time order. Never
 * throws for a missing or failing source: that source adds nothing (and a
 * warning when it failed unexpectedly). Results are cached per URL for the
 * life of the process. Only a failure to read the video's metadata throws.
 */
export function getAudienceSignals(url: string, opts: SignalOptions = {}): Promise<AudienceSignals> {
  if (opts.run || opts.info) return collect(url, opts); // injected: never cached
  let p = cache.get(url);
  if (!p) {
    p = collect(url, opts);
    p.catch(() => cache.delete(url));
    cache.set(url, p);
  }
  return p;
}

// ---------- text for agents and the CLI ----------

export function formatSignalLine(s: Signal): string {
  return `[${formatTime(s.start)}-${formatTime(s.end)}] ★${s.strength.toFixed(2)} ${s.kinds.join("+")}: ${s.evidence}`;
}

/** Compact text: a one-line summary of the strongest leads, one line per signal, then the source counts. */
export function formatSignals(r: AudienceSignals): string {
  const lines: string[] = [];
  if (r.signals.length) {
    const best = [...r.signals].sort((a, b) => b.strength - a.strength).slice(0, 3);
    lines.push(`Strongest: ${best.map((s) => `${formatTime(s.start)} (★${s.strength.toFixed(2)})`).join(", ")}`);
    lines.push(...r.signals.map(formatSignalLine));
  } else lines.push("No audience signals found (new videos often have none yet).");
  const src = r.sources;
  lines.push(
    `Sources: ${src.comments} comments fetched, ${src.timestamped} with timestamps; ` +
      `chat ${src.chatMessages === undefined ? "none" : `${src.chatMessages} messages`}; most-replayed curve ${src.replays ? "yes" : "no"}`,
  );
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  return lines.join("\n");
}

// ---------- MCP ----------

export function registerSignalTools(server: McpServer, _defaultOutDir: string) {
  server.registerTool(
    "get_audience_signals",
    {
      description:
        "What viewers already flagged in a YouTube video: comments with timestamps, bursts of live-chat messages (past live streams) and the most-replayed curve. Returns one line per lead, `[start-end] ★strength sources: evidence`, strongest summarised first, then source counts. These are leads from the audience, the strongest evidence that a moment is worth clipping, but still read the transcript there (get_transcript with from/to) and judge it yourself. New videos often have none yet. Can take up to a minute on live-stream replays.",
      inputSchema: {
        url: z.string().describe("YouTube URL"),
        maxComments: z.number().int().positive().max(2000).optional().describe("Top comments to read, default 300"),
      },
    },
    async ({ url, maxComments }) => {
      try {
        const r = await getAudienceSignals(url, { maxComments });
        return { content: [{ type: "text" as const, text: formatSignals(r) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `Error: ${(e as Error).message}` }], isError: true };
      }
    },
  );
}
