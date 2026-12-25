/**
 * Names for finished clips. A name comes from the job (its label, or the video and the time), so two different clips
 * can ask for the same one. `.clipsfarm.json` in the output folder remembers which clip each file holds: the same clip
 * made again replaces its own file, and a different clip gets the next free name (`hook.mp4`, then `hook_2.mp4`).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { processAlive, readSaved, withLock, writeFileAtomic } from "./lock.js";

interface Owner {
  /** The video and the moment. */
  clip: string;
  /** Hash of the clip and the whole job: tells two versions of one moment apart. */
  job: string;
  /** The process writing the file right now. */
  pid?: number;
}

export interface OutputRequest {
  dir: string;
  /** The wanted name, made by `slug`, so it never holds the `_` that numbered names use. */
  name: string;
  /** What follows the name, e.g. "_viral.mp4". */
  ending: string;
  /** What makes it the same clip as an earlier one. */
  clip: unknown;
  job: unknown;
  /** Files this batch has already used: no two jobs of one batch share a file. */
  taken?: Set<string>;
}

/** Files this process is writing right now, by their real path: a folder can be reached under several names. */
const writing = new Set<string>();

/**
 * The record of `dir`. A folder without one is a fresh start. A damaged one can't say what the clips already there are,
 * so each of them counts as some unknown clip and is left alone.
 */
async function readOwners(dir: string, index: string): Promise<Record<string, Owner>> {
  const text = await readSaved(index);
  if (text === undefined) return {};
  try {
    const owners: unknown = JSON.parse(text);
    if (owners && typeof owners === "object" && !Array.isArray(owners)) return owners as Record<string, Owner>;
  } catch {
    // Not JSON: damaged like the rest.
  }
  return Object.fromEntries((await readdir(dir)).filter((f) => f.endsWith(".mp4")).map((f) => [f, { clip: "", job: "" }]));
}

/** The file this very job made before, else one that holds the same clip, else the first free name. */
function pickFile({ name, ending, taken }: OutputRequest, dir: string, clip: string, job: string, owners: Record<string, Owner>): string {
  const inUse = (file: string) => {
    const full = path.join(dir, file);
    const pid = owners[file]?.pid;
    return taken?.has(full) || writing.has(full) || (pid !== undefined && pid !== process.pid && processAlive(pid));
  };
  const mine = Object.keys(owners).filter(
    (f) =>
      f.startsWith(name) && f.endsWith(ending) && /^(_\d+)?$/.test(f.slice(name.length, -ending.length)) &&
      owners[f]?.clip === clip && !inUse(f) && existsSync(path.join(dir, f)),
  );
  if (mine.length) return mine.find((f) => owners[f].job === job) ?? mine[0];
  for (let n = 1; ; n++) {
    const file = `${name}${n > 1 ? `_${n}` : ""}${ending}`;
    // A file with no record under the plain name was made before names were remembered: it is replaced, as it always was.
    if (!inUse(file) && (!existsSync(path.join(dir, file)) || (n === 1 && !(file in owners)))) return file;
  }
}

/** For `JSON.stringify`: the fields of every object in one order, so the text does not depend on how a job was written. */
const inOrder = (_key: string, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;

/** Runs `write` with the file this clip goes to, and returns that file. When `write` fails the name is free again. */
export async function withOutput(o: OutputRequest, write: (file: string) => Promise<unknown>): Promise<string> {
  await mkdir(o.dir, { recursive: true });
  const dir = await realpath(o.dir).catch(() => path.resolve(o.dir)); // some Windows drives can't tell
  const clip = JSON.stringify(o.clip);
  const job = createHash("sha1").update(JSON.stringify([o.clip, o.job], inOrder)).digest("hex").slice(0, 12);
  const index = path.join(dir, ".clipsfarm.json");
  const edit = <T>(fn: (owners: Record<string, Owner>) => T): Promise<T> =>
    withLock(dir, ".clipsfarm", async () => {
      const owners = await readOwners(dir, index);
      const result = fn(owners);
      await writeFileAtomic(index, JSON.stringify(owners, null, 1));
      return result;
    });

  let before: Owner | undefined;
  const file = await edit((owners) => {
    const picked = pickFile(o, dir, clip, job, owners);
    before = owners[picked];
    owners[picked] = { clip, job, pid: process.pid };
    writing.add(path.join(dir, picked));
    o.taken?.add(path.join(dir, picked));
    return picked;
  });
  // The caller gets the folder as it was asked for.
  const full = path.join(path.resolve(o.dir), file);
  let after = before;
  try {
    await write(full);
    after = { clip, job };
  } finally {
    writing.delete(path.join(dir, file));
    // The clip itself is done (or failed) by now: a record that can't be saved must not change that.
    await edit((owners) => {
      if (after) owners[file] = after;
      else delete owners[file];
    }).catch(() => {});
  }
  return full;
}
