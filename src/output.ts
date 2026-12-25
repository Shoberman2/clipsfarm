/**
 * Names for finished clips. A name comes from the job (its label, or the video and the time), so two different clips
 * can ask for the same one. A clip is rendered to a hidden temporary file and gets its name only when it is finished.
 * `.clipsfarm.json` in the output folder records which clip each file holds: the same clip made again replaces its own
 * file, and any other clip gets the next free name (`hook.mp4`, then `hook_2.mp4`).
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { withLock, writeFileAtomic } from "./lock.js";

/** What the record says about one file. */
interface Made {
  /** The video and the moment. */
  clip: string;
  /** Hash of the clip and the job's options: tells two versions of one moment apart. */
  job: string;
}

export interface OutputRequest {
  dir: string;
  /** The wanted name, made by `slug`, so it never holds the `_` that numbered names use. */
  name: string;
  /** What follows the name, e.g. "_viral.mp4". */
  ending: string;
  /** What makes it the same clip as an earlier one (see `clipKey`). */
  clip: unknown;
  /** Everything else the job asks for. */
  options: unknown;
  /** The files this batch has made: no two jobs of one batch share a file. */
  taken?: Set<string>;
}

/** The entries of the record that can be used. A file without one, whatever the reason, holds an unknown clip. */
async function readRecord(index: string): Promise<Record<string, Made>> {
  const saved: unknown = await readFile(index, "utf8").then((text) => JSON.parse(text)).catch(() => undefined);
  return Object.fromEntries(Object.entries(saved ?? {}).filter(([, m]) => typeof m?.clip === "string" && typeof m.job === "string"));
}

/** The file this very job made before, else the only one that holds the same clip, else the first name no file has. */
function pickFile({ name, ending, taken }: OutputRequest, dir: string, { clip, job }: Made, record: Record<string, Made>): string {
  const same = Object.keys(record).filter(
    (f) =>
      f.startsWith(name) && f.endsWith(ending) && /^(_\d+)?$/.test(f.slice(name.length, -ending.length)) &&
      record[f].clip === clip && !taken?.has(path.join(dir, f)) && existsSync(path.join(dir, f)),
  );
  const mine = same.find((f) => record[f].job === job) ?? (same.length === 1 ? same[0] : undefined);
  if (mine) return mine;
  for (let n = 1; ; n++) {
    const file = `${name}${n > 1 ? `_${n}` : ""}${ending}`;
    if (!existsSync(path.join(dir, file)) && !taken?.has(path.join(dir, file))) return file;
  }
}

/** For `JSON.stringify`: the fields of every object in one order, so the text does not depend on how a job was written. */
const inOrder = (_key: string, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;

/** The lock could not be had (a crash can hold it for two minutes). The clip is finished: it gets the first name no file has, and no record. */
async function keepAnyway({ name, ending, taken }: OutputRequest, dir: string, finished: string, why: Error): Promise<string> {
  for (let n = 1; existsSync(finished); n++) {
    const full = path.join(dir, `${name}${n > 1 ? `_${n}` : ""}${ending}`);
    try {
      await copyFile(finished, full, constants.COPYFILE_EXCL);
      taken?.add(full);
      return full;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") break;
    }
  }
  throw why;
}

/**
 * Runs `render` with a temporary file in the output folder, then gives the finished clip its name and returns that path.
 * Files `render` makes next to it must start with its name without ".mp4": what is left of them is removed.
 */
export async function withOutput(o: OutputRequest, render: (file: string) => Promise<unknown>): Promise<string> {
  const dir = path.resolve(o.dir);
  await mkdir(dir, { recursive: true });
  const stem = `.clipsfarm-${randomUUID()}`;
  try {
    await render(path.join(dir, `${stem}.mp4`));
    const job = createHash("sha1").update(JSON.stringify([o.clip, o.options], inOrder)).digest("hex").slice(0, 12);
    const made: Made = { clip: JSON.stringify(o.clip), job };
    const index = path.join(dir, ".clipsfarm.json");
    return await withLock(dir, ".clipsfarm", async () => {
      const record = await readRecord(index);
      const file = pickFile(o, dir, made, record);
      const full = path.join(dir, file);
      await rename(path.join(dir, `${stem}.mp4`), full);
      o.taken?.add(full);
      record[file] = made;
      // The clip is done by now, whatever happens to the record. An old one could say something wrong about this file: better none.
      await writeFileAtomic(index, JSON.stringify(record, null, 1)).catch(() => rm(index, { force: true })).catch(() => {});
      return full;
    }).catch((e: Error) => keepAnyway(o, dir, path.join(dir, `${stem}.mp4`), e));
  } finally {
    const left = (await readdir(dir).catch(() => [])).filter((f) => f.startsWith(stem));
    for (const f of left) await rm(path.join(dir, f), { recursive: true, force: true }).catch(() => {});
  }
}
