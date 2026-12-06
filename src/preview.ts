/**
 * Preview strips: four frames from a finished clip, tiled into one small JPEG
 * next to it, so an agent (or a person) can see at a glance whether the
 * header is cut off or a caption is misspelled.
 */
import { stat } from "node:fs/promises";
import { exec, hasCommand, limiter } from "./core.js";
import { mediaInfo } from "./tools.js";

/** Where in the clip the four frames are taken. */
export const PREVIEW_POSITIONS = [0.125, 0.375, 0.625, 0.875] as const;
/** Height of each tile in pixels. Width follows the clip's aspect ratio. */
export const PREVIEW_TILE_HEIGHT = 480;
const TARGET_BYTES = 150_000;

export const previewPathFor = (clipPath: string) => clipPath.replace(/\.[^./\\]+$/, "") + ".jpg";

/** Arguments for the single ffmpeg call: 4 seeks into the clip, scaled and tiled left to right. */
export function previewArgs(clipPath: string, out: string, durationSec: number, quality: number): string[] {
  const inputs = PREVIEW_POSITIONS.flatMap((p) => ["-ss", (durationSec * p).toFixed(3), "-i", clipPath]);
  const scaled = PREVIEW_POSITIONS.map((_, i) => `[${i}:v]scale=-2:${PREVIEW_TILE_HEIGHT},setsar=1[t${i}]`);
  const filter = `${scaled.join(";")};${PREVIEW_POSITIONS.map((_, i) => `[t${i}]`).join("")}hstack=inputs=${PREVIEW_POSITIONS.length}[out]`;
  return [
    "-y", "-loglevel", "error",
    ...inputs,
    "-filter_complex", filter,
    "-map", "[out]", "-frames:v", "1", "-update", "1", "-q:v", String(quality),
    out,
  ];
}

async function clipDuration(file: string): Promise<number> {
  // A machine running on clipsfarm's own ffmpeg has no ffprobe: read the duration from ffmpeg instead.
  if (!hasCommand("ffprobe")) {
    const { duration } = await mediaInfo(file);
    if (!(duration > 0)) throw new Error("couldn't read the clip's duration");
    return duration;
  }
  const out = JSON.parse(await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", file])) as {
    format: { duration: string };
  };
  const d = Number(out.format.duration);
  if (!(d > 0)) throw new Error("couldn't read the clip's duration");
  return d;
}

/**
 * Writes `<clip>.jpg` with frames at 12.5%, 37.5%, 62.5% and 87.5% of the clip,
 * each 480 px tall, tiled left to right. One ffmpeg call (a second, with
 * stronger compression, only if the first came out over ~150 KB). Throws on
 * failure; callers turn that into a warning.
 */
export async function makePreview(clipPath: string, durationSec?: number): Promise<string> {
  const out = previewPathFor(clipPath);
  return limiter.run(async () => {
    const duration = durationSec && durationSec > 0 ? durationSec : await clipDuration(clipPath);
    await exec("ffmpeg", previewArgs(clipPath, out, duration, 5));
    if ((await stat(out)).size > TARGET_BYTES) await exec("ffmpeg", previewArgs(clipPath, out, duration, 12));
    return out;
  });
}

/** Most preview images sent back in one MCP response. */
export const MAX_PREVIEWS_PER_RESPONSE = 6;

/**
 * Which finished clips get their preview image in this response: those with a
 * preview that hasn't been sent for this batch yet, at most `max`. `remaining`
 * counts the ones held back by the cap (they come with a later response).
 * Pure: the caller adds the paths it actually sent to `sent`.
 */
export function nextPreviews<T extends { previewPath?: string }>(
  finished: T[],
  sent: ReadonlySet<string>,
  max = MAX_PREVIEWS_PER_RESPONSE,
): { send: T[]; remaining: number } {
  const fresh = finished.filter((r) => r.previewPath && !sent.has(r.previewPath));
  return { send: fresh.slice(0, max), remaining: Math.max(0, fresh.length - max) };
}
