import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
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
  /** Removes a file, or a directory and everything in it. Only ever called with ONE entry inside a lock directory. */
  rmrf: (p: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  /** A number in [0, 1), for the random back-off. */
  random: () => number;
  /** Is a process with this id running on this machine? (`process.kill(pid, 0)`: no error or EPERM means yes.) */
  alive: (pid: number) => boolean;
  /**
   * On Windows a directory another caller has just removed stays "pending" for a moment, and `mkdir` or a write on
   * that path fails with EPERM, EACCES or EBUSY instead of EEXIST or ENOENT: those mean "busy, try again".
   */
  windows: boolean;
}

/** Is a process with this id running on this machine? */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return codeOf(e) !== "ESRCH"; // EPERM: it exists, we may just not signal it
  }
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
  alive: processAlive,
  windows: process.platform === "win32",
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

/**
 * The text of a saved file, or undefined when there is none yet. Any other failure throws: a file that can't be
 * opened must never look like an empty one, because the next write would replace it.
 */
export async function readSaved(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if (codeOf(e) === "ENOENT") return undefined;
    throw new Error(`Could not open ${file} (${codeOf(e) ?? (e as Error).message}). Nothing in it was changed.`);
  }
}

/** A holder on another host (a shared home folder) is stale after this long. */
const STALE_MS = 120_000;
/** A holder on this host whose process is alive is stale only after this long (it covers a reused process id). */
const LIVE_STALE_MS = 30 * 60_000;
const WAIT_MS = 10_000;
const MAX_TURNS = 2000;

/** The first 8 hex characters of the SHA-1 of this machine's host name. */
const HOST = createHash("sha1").update(os.hostname()).digest("hex").slice(0, 8);

const ownerName = (at: number) => `owner.${at}.${process.pid}.${HOST}.${randomBytes(6).toString("hex")}`;

interface Owner {
  at: number;
  pid: number;
  host: string;
}

/** `owner.<acquiredAtMs>.<pid>.<host>.<rand>` -> its parts; anything else -> undefined. */
function parseOwner(name: string): Owner | undefined {
  const m = /^owner\.(\d+)\.(\d+)\.([0-9a-f]{8})\.[0-9a-f]{12}$/.exec(name);
  return m ? { at: Number(m[1]), pid: Number(m[2]), host: m[3] } : undefined;
}

/** Is this holder gone? A process of this host is judged by the process itself; another host's by age. */
function isStale(o: Owner, now: number, alive: (pid: number) => boolean): boolean {
  if (o.host !== HOST) return now - o.at > STALE_MS;
  return !alive(o.pid) || now - o.at > LIVE_STALE_MS;
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const ignore = () => {};
/** What Windows reports while a removed directory is still pending removal. */
const WINDOWS_BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Runs `fn` while holding a lock directory `<dir>/<name>.lock`, so two processes
 * (a scheduled run and the MCP server, say) never write the same file at once.
 *
 * The lock is the directory (older clipsfarm versions use a bare mkdir on the same
 * path, so they still exclude each other with this one). Ownership is a file inside
 * it named `owner.<acquiredAtMs>.<pid>.<host>.<rand>`. A holder is stale when its process
 * is gone (same host), or after 30 min if the process is alive (a reused process id), or
 * after 2 min when it is on another host. A stale holder is taken over with one rename of
 * exactly its file: if it released meanwhile, or another waiter took over first, that name
 * is gone and the rename fails, so nobody else's lock is ever touched. Leftovers this
 * version does not know are removed entry by entry, never by removing the directory.
 * Release removes our file, then the (empty) directory.
 */
export async function withLock<T>(dir: string, name: string, fn: () => Promise<T>, io: Partial<LockIo> = {}): Promise<T> {
  const fs: LockIo = { ...realIo, ...io };
  await mkdir(dir, { recursive: true });
  const lock = path.join(dir, `${name}.lock`);
  const deadline = fs.now() + WAIT_MS;
  let mine: string;
  /** The last "busy" error Windows gave (see `LockIo.windows`): thrown at the wait limit, so a real permission problem still shows as one. */
  let busy: unknown;
  const isBusy = (e: unknown) => fs.windows && WINDOWS_BUSY.has(codeOf(e) as string);
  const backOff = () => fs.sleep(25 + Math.floor(fs.random() * 50));
  for (let i = 0; ; i++) {
    if (i > 0 && (fs.now() > deadline || i > MAX_TURNS)) throw busy ?? new Error(`Timed out waiting for ${lock}`);

    let made = false;
    try {
      await fs.mkdir(lock);
      made = true;
      busy = undefined;
    } catch (e) {
      if (isBusy(e)) {
        busy = e;
        await backOff();
        continue;
      }
      if (codeOf(e) !== "EEXIST") throw e;
      busy = undefined;
    }
    if (made) {
      // We made the directory. Claim it, then check nobody else wrote into it too: our directory
      // may have been removed under us and a new one made by someone else before our write landed.
      const file = path.join(lock, ownerName(fs.now()));
      try {
        await fs.writeFile(file, "");
      } catch (e) {
        if (codeOf(e) === "ENOENT") continue; // the empty directory was removed under us: start over
        await fs.rmdir(lock).catch(ignore);
        if (isBusy(e)) {
          busy = e;
          await backOff();
          continue;
        }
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
      await backOff();
      continue;
    }

    // Held by someone.
    let names: string[] | undefined;
    try {
      names = await fs.readdir(lock);
    } catch (e) {
      if (codeOf(e) === "ENOENT") continue; // released just now: retry at once, touch nothing
    }
    const owners = (names ?? []).map((n) => ({ n, o: parseOwner(n) })).filter((x): x is { n: string; o: Owner } => x.o !== undefined);
    const ageOf = async (p: string): Promise<number | undefined> => {
      try {
        return fs.now() - (await fs.stat(p)).mtimeMs;
      } catch (e) {
        return codeOf(e) === "ENOENT" ? undefined : 0;
      }
    };
    if (names && names.length === 0) {
      // An older clipsfarm holds it (its lock is an empty directory), or someone is between two steps.
      const age = await ageOf(lock);
      if (age === undefined) continue;
      if (age > STALE_MS) {
        await fs.rmdir(lock).catch(ignore); // only removes an EMPTY directory
        continue;
      }
    } else if (names && names.length === 1 && owners.length === 1 && isStale(owners[0].o, fs.now(), fs.alive)) {
      // Take over exactly this stale holder: the rename names its file.
      const file = path.join(lock, ownerName(fs.now()));
      try {
        await fs.rename(path.join(lock, owners[0].n), file);
        mine = file;
        break;
      } catch {
        /* it released, or another waiter took over first: nothing of anyone else's was touched */
      }
    } else if (names && names.length > 0 && owners.length === names.length && owners.every((x) => isStale(x.o, fs.now(), fs.alive))) {
      // Several crashed claimants left their files behind.
      for (const x of owners) await fs.unlink(path.join(lock, x.n)).catch(ignore);
      await fs.rmdir(lock).catch(ignore);
      continue;
    } else if (!names || owners.length < names.length) {
      // Entries this version does not know. An unknown entry is never a current holder's file, so removing
      // an old one (by its own age) cannot let a second writer in; the directory itself is never removed
      // recursively, and the rmdir below only succeeds when it is empty.
      let removed = false;
      for (const n of (names ?? []).filter((x) => parseOwner(x) === undefined)) {
        const entry = path.join(lock, n);
        const age = await ageOf(entry);
        if (age !== undefined && age > STALE_MS) {
          // Only a removal that worked counts: when it keeps failing the caller must sleep, not spin.
          if (await fs.rmrf(entry).then(() => true, () => false)) removed = true;
        }
      }
      if (removed) {
        await fs.rmdir(lock).catch(ignore);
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
