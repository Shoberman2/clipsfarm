/**
 * Roundups: moments from several videos (or several moments from one) stitched
 * into one 9:16 short. One header stays put while the video under it changes,
 * each part carries a small label saying where it comes from, captions run
 * throughout, and a credits file lists every source.
 *
 * Each part is an ordinary viral clip (same cut, captions, name fixes and
 * layout as `style: "viral"`), rendered with identical stream settings so the
 * parts can be joined by stream copy instead of a second encode.
 */
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  checkLength,
  clipKey,
  clipOptions,
  createViralClip,
  creditLine,
  exec,
  formatTime,
  limiter,
  parseTime,
  slug,
  type ClipJob,
  type ClipResult,
  type ViralExtras,
} from "./core.js";
import type { Batch } from "./mcp.js";
import { withOutput } from "./output.js";
import { makePreview } from "./preview.js";
import { mediaInfo, type MediaInfo } from "./tools.js";
import { videoEncoder } from "./viral.js";

export const MIN_SEGMENTS = 2;
export const MAX_SEGMENTS = 12;
/** The whole roundup, in seconds. */
export const MAX_ROUNDUP_SEC = 180;
/** How far the joined file's duration may differ from the sum of its parts before the join is redone. */
const JOIN_TOLERANCE_SEC = 0.3;

export interface RoundupSegment {
  url: string;
  start: string | number;
  end: string | number;
  /** The label shown on this part. Defaults to the video's channel. */
  source?: string;
  /** Spelling fixes for this part's captions, e.g. {from: "open ai", to: "OpenAI"}. */
  corrections?: { from: string; to: string }[];
}

export interface RoundupJob {
  /** The header, shown on every part. */
  title: string;
  segments: RoundupSegment[];
  /** Used for the output filename. Defaults to a slug of the title. */
  label?: string;
  /** Saved next to the video as `<label>_roundup.txt`, followed by one credit line per part. */
  description?: string;
  /** Animated captions. Default true. */
  captions?: boolean;
  accent?: string;
  background?: string;
  /** Applied to every part. "stack" falls back to "fit" (with a warning) for parts it doesn't suit. */
  layout?: "fit" | "stack";
  /** Max resolution height to download. Default 1080. */
  maxHeight?: number;
  /** Automatically fix names the captions misheard. Default true. */
  autoFix?: boolean;
}

export interface RoundupSegmentInfo {
  url: string;
  videoTitle?: string;
  videoId?: string;
  videoChannel?: string;
  /** Where the part starts in its source video, in seconds. */
  sourceStart?: number;
  durationSec: number;
  /** Where the part starts in the roundup, in seconds. */
  startsAt: number;
}

export interface RoundupResult extends ClipResult {
  segments?: RoundupSegmentInfo[];
}

/** Things the tests replace so no network is needed. */
export interface RoundupDeps {
  /** Cuts the plain base clip of one part (default: the normal cutter). */
  cut?: ViralExtras["cut"];
  /** Reads duration and size of a finished file (default: the ffprobe / ffmpeg reader). */
  probe?: (file: string) => Promise<MediaInfo>;
  run?: typeof exec;
}

// ---------- pure helpers ----------

/**
 * Throws a plain-words error when the job can't be a roundup. Only checks what is
 * knowable before downloading: counts, titles, the length of parts given as plain
 * times (negative "from the end" times are checked once the parts are cut).
 */
export function validateRoundup(job: RoundupJob): void {
  if (!job || typeof job !== "object") throw new Error("A roundup needs a job with a title and segments.");
  if (!job.title || !String(job.title).trim()) throw new Error("A roundup needs a title: the header shown over every part.");
  const n = job.segments?.length ?? 0;
  if (n < MIN_SEGMENTS || n > MAX_SEGMENTS) throw new Error(`A roundup needs ${MIN_SEGMENTS} to ${MAX_SEGMENTS} segments; this one has ${n}.`);
  let known = 0;
  job.segments.forEach((seg, i) => {
    const where = `Segment ${i + 1}`;
    if (!seg?.url) throw new Error(`${where} has no url.`);
    if (seg.start === undefined || seg.end === undefined) throw new Error(`${where} needs a start and an end.`);
    for (const t of [seg.start, seg.end])
      if (typeof t === "string" && (/^now$/i.test(t.trim()) || /^\d{4}-\d{2}-\d{2}T/.test(t.trim())))
        throw new Error(`${where}: roundups take times within a video, not live-stream times like "${t}".`);
    let a: number;
    let b: number;
    try {
      a = parseTime(seg.start);
      b = parseTime(seg.end);
    } catch (e) {
      throw new Error(`${where}: ${(e as Error).message}`);
    }
    if (a >= 0 && b >= 0) {
      try {
        checkLength(a, b, { url: seg.url, start: seg.start, end: seg.end });
      } catch (e) {
        throw new Error(`${where}: ${(e as Error).message}`);
      }
      known += b - a;
    }
  });
  if (known > MAX_ROUNDUP_SEC)
    throw new Error(`The segments add up to ${Math.round(known)}s; a roundup can be at most ${MAX_ROUNDUP_SEC}s. Shorten or drop some.`);
}

/** Where each part starts in the joined video, given the length of every part. */
export function startOffsets(durations: number[]): number[] {
  let t = 0;
  return durations.map((d) => {
    const at = t;
    t += d;
    return at;
  });
}

/** The post description, a blank line, then one credit line per part in play order. */
export function roundupSidecar(description: string, parts: Parameters<typeof creditLine>[0][]): string {
  return `${description.trim()}\n\n${parts.map((p) => creditLine(p)).join("\n")}\n`;
}

/** One line of a concat-demuxer list: the path single-quoted, with forward slashes (also on Windows). */
export const concatLine = (file: string) => `file '${file.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;

// ---------- joining ----------

/**
 * Joins identically encoded parts into `dest`. First by stream copy (no second encode);
 * if that fails or the joined length is off by more than 0.3 s, by a re-encode.
 * Returns a warning when the fallback was needed.
 */
export async function joinParts(
  files: string[],
  durations: number[],
  dest: string,
  deps: Pick<RoundupDeps, "probe" | "run"> = {},
): Promise<string[]> {
  const run = deps.run ?? exec;
  const probe = deps.probe ?? mediaInfo;
  const expected = durations.reduce((a, b) => a + b, 0);
  // Private scratch next to `dest` (same volume, so the final rename is atomic): two joins
  // with the same destination never share a list or a partial file.
  const scratch = await mkdtemp(`${dest}.join-`);
  const part = path.join(scratch, "part.mp4");
  const list = path.join(scratch, "list.txt");
  let problem: string | undefined;
  try {
    await writeFile(list, ["ffconcat version 1.0", ...files.map(concatLine)].join("\n"));
    try {
      await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", part]);
      const got = (await probe(part)).duration;
      if (Math.abs(got - expected) <= JOIN_TOLERANCE_SEC) {
        await rename(part, dest);
        return [];
      }
      problem = `the copy-joined video was ${got.toFixed(2)}s instead of ${expected.toFixed(2)}s`;
    } catch (e) {
      problem = `joining without re-encoding failed: ${(e as Error).message}`;
    }
    // Fallback: the concat filter decodes and encodes everything again.
    const n = files.length;
    await run("ffmpeg", [
      "-y", "-loglevel", "error",
      ...files.flatMap((f) => ["-i", f]),
      "-filter_complex", `${files.map((_, i) => `[${i}:v:0][${i}:a:0]`).join("")}concat=n=${n}:v=1:a=1[v][a]`,
      "-map", "[v]", "-map", "[a]",
      ...(await videoEncoder()),
      "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
      "-movflags", "+faststart",
      part,
    ]);
    await rename(part, dest);
    return [`The parts were joined with a re-encode because ${problem}. The result is fine but took longer.`];
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// ---------- the roundup ----------

const fail = (job: RoundupJob, t0: number, error: string): RoundupResult => ({ ok: false, job: asClipJob(job), error, elapsedMs: Date.now() - t0 });

/** The roundup as a `ClipJob`, which is the job shape every result carries. */
function asClipJob(job: RoundupJob, durationSec?: number): ClipJob {
  const first = job?.segments?.[0];
  return {
    url: first?.url ?? "",
    start: 0,
    end: durationSec ?? 0,
    label: job?.label,
    style: "viral",
    title: job?.title,
    description: job?.description,
    layout: job?.layout,
  };
}

/** Cuts, captions and renders every part, joins them, and writes the credits file. Never throws. */
export async function createRoundup(job: RoundupJob, outDir: string, deps: RoundupDeps = {}): Promise<RoundupResult> {
  const t0 = Date.now();
  let tmp: string | undefined;
  try {
    validateRoundup(job);
    const probe = deps.probe ?? mediaInfo;
    await mkdir(outDir, { recursive: true });
    tmp = await mkdtemp(path.join(os.tmpdir(), "clipsfarm-roundup-"));
    const dir = tmp;

    const parts = await Promise.all(
      job.segments.map((seg, i) =>
        createViralClip(
          {
            url: seg.url,
            start: seg.start,
            end: seg.end,
            label: `part${i}`,
            style: "viral",
            title: job.title,
            captions: job.captions,
            background: job.background,
            accent: job.accent,
            corrections: seg.corrections,
            autoFix: job.autoFix,
            layout: job.layout,
            maxHeight: job.maxHeight,
          },
          dir,
          { sourceLabel: seg.source?.trim() || ((b) => b.videoChannel ?? b.videoTitle), normalizeAudio: true, cut: deps.cut },
        ),
      ),
    );
    // A roundup with a hole in it is not what was asked for: name every part that failed.
    const failed = parts.map((r, i) => ({ r, i })).filter(({ r }) => !r.ok);
    if (failed.length)
      return fail(
        job,
        t0,
        failed
          .map(({ r, i }) => `Segment ${i + 1} (${job.segments[i].url} ${job.segments[i].start}-${job.segments[i].end}) failed: ${r.error}`)
          .join("; "),
      );

    // The real length of each rendered part decides the offsets and the total.
    const files = parts.map((r) => r.path!);
    const durations = await Promise.all(files.map(async (f) => (await probe(f)).duration));
    const total = durations.reduce((a, b) => a + b, 0);
    if (total > MAX_ROUNDUP_SEC + 0.5) return fail(job, t0, `The parts add up to ${Math.round(total)}s; a roundup can be at most ${MAX_ROUNDUP_SEC}s. Shorten or drop some.`);
    const offsets = startOffsets(durations);

    const warnings: string[] = parts.flatMap((r, i) => (r.warnings ?? []).map((w) => `Segment ${i + 1}: ${w}`));
    const output = { dir: outDir, name: slug(job.label ?? job.title), ending: "_roundup.mp4", clip: parts.map((r) => clipKey(r)), options: { ...job, segments: job.segments.map(clipOptions) } };
    const dest = await withOutput(output, async (file) => {
      warnings.push(...(await limiter.run(() => joinParts(files, durations, file, deps))));
    });

    const segments: RoundupSegmentInfo[] = parts.map((r, i) => ({
      url: job.segments[i].url,
      videoTitle: r.videoTitle,
      videoId: r.videoId,
      videoChannel: r.videoChannel,
      sourceStart: r.sourceStart,
      durationSec: Math.round(durations[i] * 1000) / 1000,
      startsAt: Math.round(offsets[i] * 1000) / 1000,
    }));

    let descriptionPath: string | undefined;
    if (job.description?.trim()) {
      const txt = dest.replace(/\.mp4$/, ".txt");
      try {
        await writeFile(
          txt,
          roundupSidecar(
            job.description,
            parts.map((r, i) => ({ ...r, job: { url: job.segments[i].url, start: job.segments[i].start, end: job.segments[i].end } })),
          ),
        );
        descriptionPath = txt;
      } catch (e) {
        warnings.push(`Couldn't save the description: ${(e as Error).message}`);
      }
    }

    let previewPath: string | undefined;
    try {
      previewPath = await makePreview(dest, total);
    } catch (e) {
      warnings.push(`Couldn't make the preview image: ${(e as Error).message}`);
    }

    const captionFixes = parts.flatMap((r) => r.captionFixes ?? []);
    return {
      ok: true,
      job: asClipJob(job, total),
      path: dest,
      durationSec: Math.round(total * 1000) / 1000,
      bytes: (await stat(dest)).size,
      elapsedMs: Date.now() - t0,
      ...(descriptionPath ? { descriptionPath } : {}),
      ...(previewPath ? { previewPath } : {}),
      ...(captionFixes.length ? { captionFixes } : {}),
      ...(warnings.length ? { warnings } : {}),
      segments,
    };
  } catch (e) {
    return fail(job, t0, (e as Error).message);
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- CLI ----------

/** `clipsfarm roundup <job.json> [--out dir]`: prints the result and sets exit code 1 on failure. */
export async function roundupCommand(pos: string[], _flags: Record<string, string | true>, outDir: string) {
  if (!pos[0]) throw new Error("usage: clipsfarm roundup <job.json> [--out dir]");
  const job = JSON.parse(await readFile(pos[0], "utf8")) as RoundupJob;
  const r = await createRoundup(job, outDir);
  if (!r.ok) {
    console.log(`✗ roundup "${job.title}": ${r.error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ ${r.path}  (${formatTime(r.durationSec!)} long, ${(r.elapsedMs / 1000).toFixed(1)}s)`);
  for (const s of r.segments ?? []) console.log(`  ${formatTime(s.startsAt)}  ${s.videoChannel ?? ""}${s.videoTitle ? ` · ${s.videoTitle}` : ""}  (${s.durationSec.toFixed(1)}s)`);
  if (r.previewPath) console.log(`  preview: ${r.previewPath}`);
  if (r.descriptionPath) console.log(`  credits: ${r.descriptionPath}`);
  if (r.captionFixes?.length)
    console.log(`  caption fixes: ${r.captionFixes.map((f) => `"${f.from}" → "${f.to}"${f.count > 1 ? ` ×${f.count}` : ""} (${f.auto ? "auto" : "yours"})`).join(", ")}`);
  if (r.warnings?.length) console.log(`  ⚠ ${r.warnings.join("\n  ⚠ ")}`);
}

// ---------- MCP ----------

/** What `registerRoundupTools` needs from the server's shared batch store (see `create_clips`). */
export interface BatchStore {
  batches: Map<string, Batch>;
  respond: (jobId: string, batch: Batch, waitSec?: number) => Promise<{ content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] }>;
  defaultWait: number;
}

export function registerRoundupTools(server: McpServer, defaultOutDir: string, store: BatchStore) {
  const time = z.union([z.string(), z.number()]).describe('Seconds (83) or "1:23" / "1:02:03.5" within the video');
  server.registerTool(
    "create_roundup",
    {
      description:
        `Join moments from several videos (or several moments from one) into ONE 1080x1920 short: a single header that stays put, a small source label (the channel) on each part, captions throughout, and a credits file. Right when several sources speak on one topic, for a "best of" one long video, or for a recap. ${MIN_SEGMENTS} to ${MAX_SEGMENTS} segments, at most ${MAX_ROUNDUP_SEC}s in all, played in the order given: put the strongest first, keep each to roughly 6 to 20 seconds, start at the line that hooks and end after the payoff. Write ONE header (6 words or fewer, max 10) that covers all of them; no em dashes, emoji or hashtags. Use plain times within each video (not live-stream times). Rendering takes a minute or more: if it is not done within waitSec you get a jobId, so call get_clips with it. The result lists each part with its startsAt offset and comes with a 4-frame preview strip: look at it, check the header fits and names are spelled right, and re-run with corrections on a segment where they are not. One failed segment fails the whole roundup. `,
      inputSchema: {
        title: z.string().describe("The header shown over every part"),
        segments: z
          .array(
            z.object({
              url: z.string().describe("YouTube URL"),
              start: time,
              end: time,
              source: z.string().optional().describe("Label for this part, default the video's channel name. Keep it short (a name, or a name and year)."),
              corrections: z
                .array(z.object({ from: z.string(), to: z.string() }))
                .optional()
                .describe('Fix names this part\'s captions got wrong, e.g. [{"from": "tango delta", "to": "Touchdown"}]. Case-insensitive whole words.'),
            }),
          )
          .min(MIN_SEGMENTS)
          .max(MAX_SEGMENTS),
        label: z.string().optional().describe("Short name used for the output file, default a slug of the title"),
        description: z
          .string()
          .optional()
          .describe("Post description, saved as <label>_roundup.txt with one credit line per segment (title, channel, timestamped link) added automatically. One or two short sentences; don't add the credits yourself."),
        captions: z.boolean().optional().describe("Animated captions, default true"),
        accent: z.string().optional().describe('Highlight colour for the spoken word, default "#FFE600"'),
        background: z.string().optional().describe('Background colour behind the video, default "#000000", or "blur"'),
        layout: z.enum(["fit", "stack"]).optional().describe('"fit" (default) or "stack" (close-up of the speaker under the full frame; widescreen talking heads only), applied to every part'),
        outDir: z.string().optional().describe(`Output directory, default ${defaultOutDir}`),
        waitSec: z.number().optional().describe(`Seconds to wait before returning, default ${store.defaultWait}`),
      },
    },
    async ({ outDir, waitSec, ...job }) => {
      const dir = path.resolve(outDir ?? defaultOutDir);
      const id = `roundup_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const batch: Batch = { results: new Array(1), done: 0, previews: true, sentPreviews: new Set() };
      batch.all = createRoundup(job, dir).then((r) => {
        batch.results[0] = r;
        batch.done++;
      });
      store.batches.set(id, batch);
      return store.respond(id, batch, waitSec);
    },
  );
}
