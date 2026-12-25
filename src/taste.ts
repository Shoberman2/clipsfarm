/**
 * Taste: what this user keeps, kills and posts, remembered in `<HOME>/taste.json`.
 * Decisions come from the review page (`clipsfarm review`) or from an agent
 * (`review_clip`), view counts of posted clips are read with yt-dlp, and a short
 * summary of all of it is fed to the moment picker so it learns what to look for.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { limiter, withRetry, ytdlp, type ClipResult, type TranscriptSegment } from "./core.js";
import { HOME } from "./env.js";
import { readSaved, withLock, writeFileAtomic } from "./lock.js";
import { previewPathFor } from "./preview.js";
import type { InboxItem } from "./watch.js";

export type Decision = "keep" | "kill";

export interface TasteEntry {
  id: string;
  path: string;
  previewPath?: string;
  videoId?: string;
  url?: string;
  channel?: string;
  videoTitle?: string;
  start?: number;
  end?: number;
  durationSec?: number;
  hook?: string;
  description?: string;
  kind?: string;
  score?: number;
  why?: string;
  evidence?: string;
  excerpt?: string;
  /** "watch:<id>", "live:<videoId>" or "agent". */
  source: string;
  createdAt: string;
  decision?: Decision;
  note?: string;
  decidedAt?: string;
  postedUrl?: string;
  views?: number;
  /** When the view count was last read successfully. */
  viewsAt?: string;
  /** When a read was last tried, failed or not. Throttles retries. */
  viewsTriedAt?: string;
}

export interface TasteFilter {
  decision?: Decision | "undecided";
  posted?: boolean;
}

export interface SyncReport {
  /** Entries a read was tried for. */
  checked: number;
  /** Entries skipped because they were read recently. */
  skipped: number;
  changed: { id: string; hook?: string; from?: number; to: number }[];
  warnings: string[];
}

export interface TasteCounts {
  kept: number;
  killed: number;
  undecided: number;
  posted: number;
  withViews: number;
}

export interface TasteStore {
  list(filter?: TasteFilter): Promise<TasteEntry[]>;
  get(idOrPath: string): Promise<TasteEntry | undefined>;
  add(entries: TasteEntry[]): Promise<number>;
  decide(idOrPath: string, decision: Decision, note?: string): Promise<TasteEntry>;
  undecide(idOrPath: string): Promise<TasteEntry>;
  setPosted(idOrPath: string, url: string): Promise<TasteEntry>;
  syncViews(opts?: { force?: boolean; limit?: number; onProgress?: (done: number, total: number) => void }): Promise<SyncReport>;
  summary(): Promise<string>;
  counts(): Promise<TasteCounts>;
  /** Remember what is known about a clip an agent just rendered, so a later decision can use it. */
  noteClip(result: ClipResult): void;
}

export const VIEWS_THROTTLE_MS = 6 * 3600_000;
const MAX_UNDECIDED = 500;
const MIN_DECISIONS = 3;
const SUMMARY_LIMIT = 1500;

// ---------- pure helpers ----------

export const entryId = (clipPath: string): string => createHash("sha1").update(path.resolve(clipPath)).digest("hex").slice(0, 12);

/** What is said in `[start, end]`, as one line of at most `max` characters. */
export function excerptFor(segs: TranscriptSegment[], start: number, end: number, max = 200): string | undefined {
  const text = segs
    .filter((s) => s.end > start && s.start < end)
    .map((s) => s.text.trim())
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  if (text.length <= max) return text;
  return text.slice(0, max).replace(/\s+\S*$/, "") + "…";
}

/** Undecided entries for every clip of a clipped inbox item (watch or live follow). */
export function entriesFromItem(item: InboxItem, now = new Date().toISOString(), exists: (p: string) => boolean = existsSync): TasteEntry[] {
  if (item.status !== "clipped" || !item.clips?.length) return [];
  const source = item.watchId.startsWith("live:") ? item.watchId : `watch:${item.watchId}`;
  return item.clips.map((clip, i) => {
    const pick = item.picks?.find((p) => p.path === clip) ?? item.picks?.[i];
    const e: TasteEntry = { id: entryId(clip), path: clip, source, createdAt: now };
    const preview = previewPathFor(clip);
    if (exists(preview)) e.previewPath = preview;
    e.videoId = item.videoId;
    // A live clip's pick has no position in a finished video, so its link carries no time.
    const live = source.startsWith("live:");
    e.url = pick && !live ? `${item.url}${item.url.includes("?") ? "&" : "?"}t=${Math.floor(pick.start)}s` : item.url;
    if (item.channel) e.channel = item.channel;
    e.videoTitle = item.title;
    if (pick) {
      if (!live) {
        e.start = pick.start;
        e.end = pick.end;
      }
      if (pick.end > pick.start) e.durationSec = Number((pick.end - pick.start).toFixed(1));
      for (const k of ["hook", "description", "kind", "score", "why", "evidence", "excerpt"] as const) if (pick[k] !== undefined) (e as unknown as Record<string, unknown>)[k] = pick[k];
    }
    return e;
  });
}

/** Parses the `<name>.txt` that sits next to a clip made with a description: the post text and the source line. */
export function parseDescriptionFile(text: string): { description?: string; videoTitle?: string; channel?: string; url?: string } {
  const [body, ...rest] = text.split(/\n\s*\n(?=Source: )/);
  const out: ReturnType<typeof parseDescriptionFile> = {};
  if (body.trim() && !body.startsWith("Source: ")) out.description = body.trim();
  const m = /^Source: (?:"(.*)"|the original video)(?: by (.*?))? (https?:\/\/\S+)\s*$/m.exec(rest.join("\n\n") || (body.startsWith("Source: ") ? body : ""));
  if (m) {
    if (m[1]) out.videoTitle = m[1];
    if (m[2]) out.channel = m[2];
    out.url = m[3];
  }
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const label = (e: TasteEntry) => clip(oneLine(e.hook ?? e.videoTitle ?? path.basename(e.path)).replace(/"/g, "'"), 80);
const when = (e: TasteEntry) => e.decidedAt ?? e.createdAt;

/**
 * A short text block for prompts, or "" when there are fewer than 3 decisions.
 * Newest 8 kept and 8 killed (notes first), the 3 best and 3 worst posted clips by views.
 */
export function formatSummary(entries: TasteEntry[]): string {
  const decided = entries.filter((e) => e.decision);
  if (decided.length < MIN_DECISIONS) return "";
  const pick = (d: Decision) =>
    decided
      .filter((e) => e.decision === d)
      .sort((a, b) => Number(!!b.note) - Number(!!a.note) || when(b).localeCompare(when(a)))
      .slice(0, 8);
  const item = (e: TasteEntry) =>
    `"${label(e)}"${e.kind ? ` (${e.kind})` : ""}${e.note ? `: ${clip(oneLine(e.note), 100)}` : ""}`;
  const withViews = entries.filter((e) => e.postedUrl && typeof e.views === "number").sort((a, b) => b.views! - a.views!);
  const best = withViews.slice(0, 3);
  const worst = withViews.slice(3).slice(-3);
  const posted = [...best, ...worst].map((e) => `"${label(e)}" ${e.views!.toLocaleString("en-US")} views`);

  const lists = { kept: pick("keep").map(item), killed: pick("kill").map(item), posted };
  const build = () =>
    [
      "What this account keeps and kills (learn the taste; do not copy these hooks):",
      lists.kept.length ? `Kept: ${lists.kept.join("; ")}` : "",
      lists.killed.length ? `Killed: ${lists.killed.join("; ")}` : "",
      lists.posted.length ? `Posted results: ${lists.posted.join("; ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  let text = build();
  // Over the budget: drop the last (oldest, no-note) item of the longest list until it fits.
  while (text.length > SUMMARY_LIMIT) {
    const longest = (Object.values(lists) as string[][]).reduce((a, b) => (b.join("; ").length > a.join("; ").length ? b : a));
    if (longest.length <= 1) break;
    longest.pop();
    text = build();
  }
  return text.length > SUMMARY_LIMIT ? text.slice(0, SUMMARY_LIMIT - 1) + "…" : text;
}

export function countEntries(entries: TasteEntry[]): TasteCounts {
  return {
    kept: entries.filter((e) => e.decision === "keep").length,
    killed: entries.filter((e) => e.decision === "kill").length,
    undecided: entries.filter((e) => !e.decision).length,
    posted: entries.filter((e) => e.postedUrl).length,
    withViews: entries.filter((e) => typeof e.views === "number").length,
  };
}

/** Tolerant parse of taste.json: a missing, broken or older file gives what can be used. */
export const parseTasteFile = (text: string | undefined): TasteEntry[] => readTaste(text).entries;

/** The usable entries, and whether anything else was in the file. */
function readTaste(text: string | undefined): { entries: TasteEntry[]; damaged: boolean } {
  if (!text?.trim()) return { entries: [], damaged: false };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { entries: [], damaged: true };
  }
  const list = Array.isArray(raw) ? raw : (raw as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(list)) return { entries: [], damaged: true };
  const out: TasteEntry[] = [];
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const e = r as Partial<TasteEntry>;
    if (typeof e.path !== "string" || !e.path) continue;
    out.push({
      ...e,
      path: e.path,
      id: typeof e.id === "string" && e.id ? e.id : entryId(e.path),
      source: typeof e.source === "string" ? e.source : "agent",
      createdAt: typeof e.createdAt === "string" ? e.createdAt : new Date(0).toISOString(),
      decision: e.decision === "keep" || e.decision === "kill" ? e.decision : undefined,
    });
  }
  return { entries: out, damaged: out.length < list.length };
}

/** The public view count of a posted clip: one `yt-dlp -J` read, works for YouTube, TikTok, Instagram, X and others. */
export async function fetchViewCount(url: string): Promise<number | undefined> {
  const out = await withRetry(() => ytdlp(["-J", "--no-playlist", "--no-warnings", url], 90_000));
  const n = (JSON.parse(out) as { view_count?: unknown }).view_count;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

// ---------- the store ----------

export function createTasteStore(opts: { home?: string; fetchViews?: (url: string) => Promise<number | undefined>; now?: () => number } = {}): TasteStore {
  const home = opts.home ?? HOME;
  const file = path.join(home, "taste.json");
  const fetchViews = opts.fetchViews ?? fetchViewCount;
  const now = opts.now ?? Date.now;
  const known = new Map<string, ClipResult>();

  const read = async () => parseTasteFile(await readSaved(file));

  async function update<T>(fn: (entries: TasteEntry[]) => T | Promise<T>): Promise<T> {
    return withLock(home, "taste", async () => {
      const { entries: saved, damaged } = readTaste(await readSaved(file));
      const usable = saved.length;
      let entries = saved;
      const result = await fn(entries);
      const undecided = entries.filter((e) => !e.decision);
      if (undecided.length > MAX_UNDECIDED) {
        const drop = new Set(undecided.slice(0, undecided.length - MAX_UNDECIDED).map((e) => e.id));
        entries = entries.filter((e) => !drop.has(e.id));
      }
      // What can't be used is about to be left out of the file: keep the file as it was, never silently overwrite it.
      if (damaged) {
        let kept = `${file}.corrupt`;
        for (let n = 2; existsSync(kept); n++) kept = `${file}.corrupt-${n}`;
        await copyFile(file, kept);
        console.error(`${file} was damaged: clipsfarm goes on with the ${usable} clips it could read. The file as it was is kept in ${kept}.`);
      }
      await writeFileAtomic(file, JSON.stringify({ version: 1, entries }, null, 2));
      return result;
    });
  }

  const find = (entries: TasteEntry[], key: string) => {
    const abs = path.resolve(key);
    return entries.find((e) => e.id === key || e.path === key || path.resolve(e.path) === abs);
  };

  /** An entry for a clip nothing has recorded yet: from the render result when this process made it, else from the files next to it. */
  async function entryFromFile(key: string): Promise<TasteEntry> {
    const abs = path.resolve(key);
    const st = await stat(abs).catch(() => undefined);
    if (!st?.isFile()) throw new Error(`No clip with id or path "${key}". Pass the clip's file path or an id from the review list.`);
    const e: TasteEntry = { id: entryId(abs), path: abs, source: "agent", createdAt: new Date(now()).toISOString() };
    const preview = previewPathFor(abs);
    if (existsSync(preview)) e.previewPath = preview;
    const r = known.get(abs);
    if (r) {
      e.hook = r.job.title || undefined;
      e.description = r.job.description;
      e.videoId = r.videoId;
      e.videoTitle = r.videoTitle;
      e.channel = r.videoChannel;
      e.url = r.videoId ? `https://www.youtube.com/watch?v=${r.videoId}${r.sourceStart !== undefined && !r.live ? `&t=${Math.floor(r.sourceStart)}s` : ""}` : r.job.url;
      if (r.sourceStart !== undefined) {
        e.start = Number(r.sourceStart.toFixed(2));
        if (r.durationSec) e.end = Number((r.sourceStart + r.durationSec).toFixed(2));
      }
      e.durationSec = r.durationSec;
    }
    const sidecar = abs.replace(/\.[^./\\]+$/, "") + ".txt";
    const txt = await readFile(sidecar, "utf8").then(parseDescriptionFile, () => undefined);
    if (txt) {
      e.description ??= txt.description;
      e.videoTitle ??= txt.videoTitle;
      e.channel ??= txt.channel;
      e.url ??= txt.url;
    }
    for (const k of Object.keys(e) as (keyof TasteEntry)[]) if (e[k] === undefined) delete e[k];
    return e;
  }

  async function mutate(key: string, fn: (e: TasteEntry) => void): Promise<TasteEntry> {
    // Resolve a missing entry before taking the lock: it reads files and must not hold the lock while it does.
    const fresh = find(await read(), key) ? undefined : await entryFromFile(key);
    return update((entries) => {
      let e = find(entries, key);
      if (!e) {
        e = fresh ?? ({} as TasteEntry);
        if (!e.id) throw new Error(`No clip with id or path "${key}".`);
        entries.push(e);
      }
      fn(e);
      return { ...e };
    });
  }

  return {
    async list(filter = {}) {
      const all = await read();
      return all
        .filter((e) => (filter.decision === undefined ? true : filter.decision === "undecided" ? !e.decision : e.decision === filter.decision))
        .filter((e) => (filter.posted === undefined ? true : !!e.postedUrl === filter.posted))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    },
    async get(key) {
      return find(await read(), key);
    },
    async add(entries) {
      if (!entries.length) return 0;
      return update((all) => {
        let added = 0;
        for (const e of entries) {
          if (all.some((x) => x.id === e.id)) continue;
          all.push(e);
          added++;
        }
        return added;
      });
    },
    decide(key, decision, note) {
      return mutate(key, (e) => {
        e.decision = decision;
        e.decidedAt = new Date(now()).toISOString();
        if (note !== undefined) {
          const n = note.trim();
          if (n) e.note = n;
          else delete e.note;
        }
      });
    },
    async undecide(key) {
      return mutate(key, (e) => {
        delete e.decision;
        delete e.decidedAt;
        delete e.note;
      });
    },
    setPosted(key, url) {
      const u = url.trim();
      if (u) {
        let parsed: URL | undefined;
        try {
          parsed = new URL(u);
        } catch {
          /* handled below */
        }
        if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return Promise.reject(new Error("The posted link must start with http:// or https://."));
      }
      return mutate(key, (e) => {
        if (!u) {
          delete e.postedUrl;
          delete e.views;
          delete e.viewsAt;
          delete e.viewsTriedAt;
        } else if (e.postedUrl !== u) {
          e.postedUrl = u;
          delete e.views;
          delete e.viewsAt;
          delete e.viewsTriedAt;
        }
      });
    },
    async syncViews({ force = false, limit, onProgress } = {}) {
      const report: SyncReport = { checked: 0, skipped: 0, changed: [], warnings: [] };
      const due: TasteEntry[] = [];
      for (const e of await read()) {
        if (e.decision !== "keep" || !e.postedUrl) continue;
        const last = Date.parse(e.viewsTriedAt ?? e.viewsAt ?? "");
        if (!force && Number.isFinite(last) && now() - last < VIEWS_THROTTLE_MS) report.skipped++;
        else due.push(e);
      }
      // Never read, then oldest read first.
      due.sort((a, b) => (a.viewsTriedAt ?? a.viewsAt ?? "").localeCompare(b.viewsTriedAt ?? b.viewsAt ?? ""));
      const batch = limit === undefined ? due : due.slice(0, Math.max(0, limit));
      report.skipped += due.length - batch.length;
      let done = 0;
      onProgress?.(0, batch.length);
      const results = await Promise.all(
        batch.map(async (e) => {
          const r = await limiter
            .run(() => fetchViews(e.postedUrl!))
            .then((views) => ({ views }), (err: Error) => ({ error: err.message }));
          onProgress?.(++done, batch.length);
          return { e, ...r };
        }),
      );
      report.checked = batch.length;
      const stamp = new Date(now()).toISOString();
      await update((entries) => {
        for (const r of results) {
          const e = entries.find((x) => x.id === r.e.id);
          // The link changed while we were reading the old one: this count belongs to a link the entry no longer has.
          if (!e || e.postedUrl !== r.e.postedUrl) continue;
          e.viewsTriedAt = stamp;
          if ("error" in r) report.warnings.push(`${label(r.e)}: could not read the view count (${clip(oneLine(r.error ?? ""), 120)})`);
          else if (r.views === undefined) report.warnings.push(`${label(r.e)}: the page shows no view count`);
          else {
            if (e.views !== r.views) report.changed.push({ id: e.id, hook: e.hook, from: e.views, to: r.views });
            e.views = r.views;
            e.viewsAt = stamp;
          }
        }
      });
      return report;
    },
    async summary() {
      return formatSummary(await read());
    },
    async counts() {
      return countEntries(await read());
    },
    noteClip(result) {
      if (!result.ok || !result.path) return;
      known.set(path.resolve(result.path), result);
      if (known.size > 500) known.delete(known.keys().next().value as string);
    },
  };
}

// ---------- the default store, on <HOME> ----------

let defaultStore: TasteStore | undefined;
export const tasteStore = (): TasteStore => (defaultStore ??= createTasteStore());

export const listTaste = (filter?: TasteFilter) => tasteStore().list(filter);
export const decide = (idOrPath: string, decision: Decision, note?: string) => tasteStore().decide(idOrPath, decision, note);
export const undecide = (idOrPath: string) => tasteStore().undecide(idOrPath);
export const setPosted = (idOrPath: string, url: string) => tasteStore().setPosted(idOrPath, url);
export const syncViews = (opts?: { force?: boolean; limit?: number }) => tasteStore().syncViews(opts);
export const tasteSummary = () => tasteStore().summary();
export const tasteCounts = () => tasteStore().counts();
export const addTasteEntries = (entries: TasteEntry[]) => tasteStore().add(entries);
/** Remember a rendered clip (called by the MCP `create_clips` tool) so `review_clip` knows where it came from. */
export const noteRenderedClip = (r: ClipResult) => tasteStore().noteClip(r);

// ---------- text for the CLI and MCP ----------

export function formatCounts(c: TasteCounts): string {
  return `${c.kept} kept, ${c.killed} killed, ${c.undecided} to review, ${c.posted} posted (${c.withViews} with view counts)`;
}

export function formatSync(r: SyncReport): string {
  if (!r.checked) return r.skipped ? `Nothing to check: ${r.skipped} posted clip(s) were read in the last 6 hours (use force to read them anyway).` : "No kept clips with a posted link.";
  const lines = [`Checked ${r.checked} posted clip(s), ${r.changed.length} changed.`];
  for (const c of r.changed) lines.push(`  "${clip(oneLine(c.hook ?? c.id), 60)}": ${c.from === undefined ? "" : `${c.from.toLocaleString("en-US")} to `}${c.to.toLocaleString("en-US")} views`);
  for (const w of r.warnings) lines.push(`  warning: ${w}`);
  return lines.join("\n");
}

// ---------- MCP tools ----------

export function registerTasteTools(server: McpServer, _defaultOutDir: string, store: () => TasteStore = tasteStore) {
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const fail = (e: unknown) => ({ content: [{ type: "text" as const, text: `Error: ${(e as Error).message}` }], isError: true });

  server.registerTool(
    "get_taste",
    {
      description:
        "What this user keeps, kills and posts, with view counts of posted clips. Read this before picking moments, and let it shift what you score highly (copy the pattern, never the hooks). Returns the summary (empty until the user has made 3 decisions) and counts.",
      inputSchema: {},
    },
    async () => {
      try {
        const s = store();
        const summary = await s.summary();
        return text(`${summary || "Not enough decisions yet to learn from (needs 3 kept or killed clips)."}\n\n${formatCounts(await s.counts())}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "review_clip",
    {
      description:
        "Record what the user said about a clip so future picks learn from it: keep or kill, with their reason if they gave one. Pass postedUrl once the user has posted the clip so its view counts can be tracked.",
      inputSchema: {
        clip: z.string().describe("The clip's file path (the path in create_clips results) or an id from the review page"),
        decision: z.enum(["keep", "kill"]),
        note: z.string().optional().describe("Why, in the user's words"),
        postedUrl: z.string().optional().describe("Where the user posted it (YouTube, TikTok, Instagram, X and others work)"),
      },
    },
    async ({ clip: key, decision, note, postedUrl }) => {
      try {
        const s = store();
        let e = await s.decide(key, decision, note);
        if (postedUrl) e = await s.setPosted(key, postedUrl);
        return text(`Recorded: ${decision} "${e.hook ?? path.basename(e.path)}"${e.postedUrl ? ", posted link saved" : ""}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "sync_views",
    {
      description: "Refresh the view counts of kept clips that have a posted link, now. Clips read in the last 6 hours are skipped unless force is true. Returns what changed.",
      inputSchema: { force: z.boolean().optional() },
    },
    async ({ force }) => {
      try {
        return text(formatSync(await store().syncViews({ force })));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
