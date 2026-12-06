import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/** The file calls `withLock` makes, replaceable so a test can interleave them. */
export interface LockIo {
  mkdir: (p: string) => Promise<unknown>;
  stat: (p: string) => Promise<{ mtimeMs: number }>;
  rename: (from: string, to: string) => Promise<unknown>;
  rm: (p: string) => Promise<unknown>;
  writeFile: (p: string, text: string) => Promise<unknown>;
  readFile: (p: string) => Promise<string>;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
}

const realIo: LockIo = {
  mkdir: (p) => mkdir(p),
  stat: (p) => stat(p),
  rename: (a, b) => rename(a, b),
  rm: (p) => rm(p, { recursive: true, force: true }),
  writeFile: (p, text) => writeFile(p, text),
  readFile: (p) => readFile(p, "utf8"),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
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
 * Runs `fn` while holding a lock directory `<dir>/<name>.lock`, so two processes
 * (a scheduled run and the MCP server, say) never write the same file at once.
 * Locks older than 2 min are stale and taken over: the stale directory is renamed
 * away first (atomic, so only one waiter wins), then removed. The holder writes an
 * owner token into the directory and only removes the lock if its token is still there.
 */
export async function withLock<T>(dir: string, name: string, fn: () => Promise<T>, io: Partial<LockIo> = {}): Promise<T> {
  const fs: LockIo = { ...realIo, ...io };
  await mkdir(dir, { recursive: true });
  const lock = path.join(dir, `${name}.lock`);
  const ownerFile = path.join(lock, "owner");
  const token = unique();
  for (let i = 0; ; i++) {
    let taken = false;
    try {
      await fs.mkdir(lock);
      taken = true;
    } catch {
      /* held by someone else */
    }
    if (taken) {
      try {
        await fs.writeFile(ownerFile, token);
      } catch (e) {
        await fs.rm(lock).catch(() => {});
        throw e;
      }
      break;
    }
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.stat(lock)).mtimeMs;
    } catch (e) {
      // Released between our mkdir and stat: try again straight away, and do not touch the lock.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      mtimeMs = fs.now();
    }
    if (fs.now() - mtimeMs > 120_000) {
      const grave = `${lock}.stale-${unique()}`;
      try {
        await fs.rename(lock, grave);
      } catch {
        continue; // another waiter took it over first
      }
      // We may have moved a fresh lock a third process took after our stat: put it back.
      const moved = await fs.stat(grave).then((s) => s.mtimeMs, () => 0);
      if (fs.now() - moved <= 120_000) await fs.rename(grave, lock).catch(() => fs.rm(grave).catch(() => {}));
      else await fs.rm(grave).catch(() => {});
      continue;
    }
    if (i > 200) throw new Error(`Timed out waiting for ${lock}`);
    await fs.sleep(50);
  }
  try {
    return await fn();
  } finally {
    // Only remove a lock that is still ours: a takeover may have replaced it.
    const owner = await fs.readFile(ownerFile).catch(() => undefined);
    if (owner === token) await fs.rm(lock).catch(() => {});
  }
}
