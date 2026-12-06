import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** The file calls `withLock` makes, replaceable so a test can interleave them. Errors carry `code` as Node's do. */
export interface LockIo {
  mkdir: (p: string) => Promise<unknown>;
  writeFile: (p: string, text: string) => Promise<unknown>;
  readdir: (p: string) => Promise<string[]>;
  stat: (p: string) => Promise<{ mtimeMs: number }>;
  rename: (from: string, to: string) => Promise<unknown>;
  unlink: (p: string) => Promise<unknown>;
  /** Removes an EMPTY directory only. */
  rmdir: (p: string) => Promise<unknown>;
  /** Removes a directory and everything in it. */
  rmrf: (p: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  /** A number in [0, 1), for the random back-off. */
  random: () => number;
}

const realIo: LockIo = {
  mkdir: (p) => mkdir(p),
  writeFile: (p, text) => writeFile(p, text),
  readdir: (p) => readdir(p),
  stat: (p) => stat(p),
  rename: (a, b) => rename(a, b),
  unlink: (p) => unlink(p),
  rmdir: (p) => rmdir(p),
  rmrf: (p) => rm(p, { recursive: true, force: true }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  random: () => Math.random(),
};

const unique = () => `${process.pid}-${randomBytes(6).toString("hex")}`;

/** A temp name next to `file` that no other writer shares. */
export const uniqueTmp = (file: string) => `${file}.${unique()}.tmp`;

/** Writes `text` to a private temp file and renames it onto `file`; a failed write leaves no temp file. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  const tmp = uniqueTmp(file);
  try {
    await writeFile(tmp, text);
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

const STALE_MS = 120_000;
const WAIT_MS = 10_000;
const MAX_TURNS = 2000;

const ownerName = (at: number, token: string) => `owner.${at}.${token}`;

/** `owner.<acquiredAtMs>.<token>` -> its parts; anything else -> undefined. */
function parseOwner(name: string): { at: number; token: string } | undefined {
  const m = /^owner\.(\d+)\.([0-9a-f-]+)$/.exec(name);
  return m ? { at: Number(m[1]), token: m[2] } : undefined;
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const ignore = () => {};

/**
 * Runs `fn` while holding a lock directory `<dir>/<name>.lock`, so two processes
 * (a scheduled run and the MCP server, say) never write the same file at once.
 *
 * The lock is the directory (older clipsfarm versions use a bare mkdir on the same
 * path, so they still exclude each other with this one). Ownership is a file inside
 * it named `owner.<acquiredAtMs>.<token>`. A holder older than 2 min is stale and is
 * taken over with one rename of exactly its file: if it released meanwhile, or another
 * waiter took over first, that name is gone and the rename fails, so nobody else's
 * lock is ever touched. Release removes our file, then the (empty) directory.
 */
export async function withLock<T>(dir: string, name: string, fn: () => Promise<T>, io: Partial<LockIo> = {}): Promise<T> {
  const fs: LockIo = { ...realIo, ...io };
  await mkdir(dir, { recursive: true });
  const lock = path.join(dir, `${name}.lock`);
  const token = unique();
  const deadline = fs.now() + WAIT_MS;
  let mine: string;
  for (let i = 0; ; i++) {
    if (i > 0 && (fs.now() > deadline || i > MAX_TURNS)) throw new Error(`Timed out waiting for ${lock}`);

    let made = false;
    try {
      await fs.mkdir(lock);
      made = true;
    } catch (e) {
      if (codeOf(e) !== "EEXIST") throw e;
    }
    if (made) {
      // We made the directory. Claim it, then check nobody else wrote into it too: our directory
      // may have been removed under us and a new one made by someone else before our write landed.
      const file = path.join(lock, ownerName(fs.now(), token));
      try {
        await fs.writeFile(file, "");
      } catch (e) {
        if (codeOf(e) === "ENOENT") continue; // the empty directory was removed under us: start over
        await fs.rmdir(lock).catch(ignore);
        throw e;
      }
      const names = await fs.readdir(lock).catch(() => [] as string[]);
      if (names.length === 1 && names[0] === path.basename(file)) {
        mine = file;
        break;
      }
      // Two claimants saw each other: both back off and retry.
      await fs.unlink(file).catch(ignore);
      await fs.rmdir(lock).catch(ignore);
      await fs.sleep(25 + Math.floor(fs.random() * 50));
      continue;
    }

    // Held by someone.
    let names: string[] | undefined;
    try {
      names = await fs.readdir(lock);
    } catch (e) {
      if (codeOf(e) === "ENOENT") continue; // released just now: retry at once, touch nothing
    }
    const owners = (names ?? []).map((n) => ({ n, o: parseOwner(n) })).filter((x): x is { n: string; o: { at: number; token: string } } => x.o !== undefined);
    const lockAge = async (): Promise<number | undefined> => {
      try {
        return fs.now() - (await fs.stat(lock)).mtimeMs;
      } catch (e) {
        return codeOf(e) === "ENOENT" ? undefined : 0;
      }
    };
    if (names && names.length === 0) {
      // An older clipsfarm holds it (its lock is an empty directory), or someone is between two steps.
      const age = await lockAge();
      if (age === undefined) continue;
      if (age > STALE_MS) {
        await fs.rmdir(lock).catch(ignore); // only removes an EMPTY directory
        continue;
      }
    } else if (names && names.length === 1 && owners.length === 1 && fs.now() - owners[0].o.at > STALE_MS) {
      // Take over exactly this stale holder: the rename names its file.
      const file = path.join(lock, ownerName(fs.now(), token));
      try {
        await fs.rename(path.join(lock, owners[0].n), file);
        mine = file;
        break;
      } catch {
        /* it released, or another waiter took over first: nothing of anyone else's was touched */
      }
    } else if (names && names.length > 0 && owners.length === names.length && owners.every((x) => fs.now() - x.o.at > STALE_MS)) {
      // Two crashed claimants left their files behind.
      for (const x of owners) await fs.unlink(path.join(lock, x.n)).catch(ignore);
      await fs.rmdir(lock).catch(ignore);
      continue;
    } else if (!names || owners.length < names.length) {
      // Leftovers this version does not know: last resort, the old behaviour once the lock is old.
      const age = await lockAge();
      if (age === undefined) continue;
      if (age > STALE_MS) {
        await fs.rmrf(lock).catch(ignore);
        continue;
      }
    }
    await fs.sleep(50);
  }
  try {
    return await fn();
  } finally {
    // Give up ownership first. If our file is gone we were taken over: the lock is not ours to remove.
    if (await fs.unlink(mine).then(() => true, () => false)) await fs.rmdir(lock).catch(ignore);
  }
}
