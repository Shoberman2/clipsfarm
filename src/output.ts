/**
 * Names for finished clips. A name comes from the job (its label, or the video and the time), so two different clips
 * can ask for the same one. `.clipsfarm.json` in the output folder remembers which clip each file holds: the same clip
 * made again replaces its own file, and a different clip gets the next free name (`hook.mp4`, then `hook_2.mp4`).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { processAlive, readSaved, withLock, writeFileAtomic } from "./lock.js";

interface Owner {
  /** The source and the times asked for. */
  clip: string;
  /** Hash of the whole job: tells two versions of one moment apart. */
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

/** Files this process is writing right now. */
const writing = new Set<string>();

function pickFile({ name, ending, taken }: OutputRequest, dir: string, clip: string, job: string, owners: Record<string, Owner>): string {
  let earlier: string | undefined;
  for (let n = 1; ; n++) {
    const file = `${name}${n > 1 ? `_${n}` : ""}${ending}`;
    const full = path.join(dir, file);
    const owner = owners[file];
    const pid = owner?.pid;
    if (taken?.has(full) || writing.has(full) || (pid !== undefined && pid !== process.pid && processAlive(pid))) continue;
    // A file with no record under the plain name was made before names were remembered: it is replaced, as it always was.
    if (!existsSync(full) || (n === 1 && !owner)) return earlier ?? file;
    if (owner?.job === job) return file;
    if (owner?.clip === clip) earlier ??= file;
  }
}

/** Runs `write` with the file this clip goes to, and returns that file. When `write` fails the name is free again. */
export async function withOutput(o: OutputRequest, write: (file: string) => Promise<unknown>): Promise<string> {
  const dir = path.resolve(o.dir);
  const clip = JSON.stringify(o.clip);
  const job = createHash("sha1").update(JSON.stringify(o.job)).digest("hex").slice(0, 12);
  const index = path.join(dir, ".clipsfarm.json");
  const edit = <T>(fn: (owners: Record<string, Owner>) => T): Promise<T> =>
    withLock(dir, ".clipsfarm", async () => {
      let owners: Record<string, Owner> = {};
      try {
        owners = JSON.parse((await readSaved(index)) ?? "{}") as Record<string, Owner>;
      } catch (e) {
        // A damaged record only costs the numbering; a file that can't be opened is a real problem.
        if (!(e instanceof SyntaxError)) throw e;
      }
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
  const full = path.join(dir, file);
  let after = before;
  try {
    await write(full);
    after = { clip, job };
  } finally {
    writing.delete(full);
    // The clip itself is done (or failed) by now: a record that can't be saved must not change that.
    await edit((owners) => {
      if (after) owners[file] = after;
      else delete owners[file];
    }).catch(() => {});
  }
  return full;
}
