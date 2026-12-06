import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withLock, writeFileAtomic, type LockIo } from "../src/lock.js";
import { createTasteStore, parseTasteFile, type TasteEntry } from "../src/taste.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "clipsfarm-lock-"));
const tick = () => new Promise((r) => setTimeout(r, 2));

// ---------- an in-memory file system, so a test can interleave the lock's file calls exactly ----------

const fsError = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });

/** Directories with their files and modification times; every call is atomic like the real one. */
function memFs(clock: { t: number }) {
  const dirs = new Map<string, { mtime: number; files: Set<string> }>();
  const parent = (p: string) => path.dirname(p);
  const touch = (d: string) => (dirs.get(d)!.mtime = clock.t);
  const io = {
    mkdir: async (p: string) => {
      if (dirs.has(p)) throw fsError("EEXIST");
      dirs.set(p, { mtime: clock.t, files: new Set() });
    },
    writeFile: async (p: string) => {
      const d = dirs.get(parent(p));
      if (!d) throw fsError("ENOENT");
      d.files.add(path.basename(p));
      touch(parent(p));
    },
    readdir: async (p: string) => {
      const d = dirs.get(p);
      if (!d) throw fsError("ENOENT");
      return [...d.files];
    },
    stat: async (p: string) => {
      const d = dirs.get(p);
      if (!d) throw fsError("ENOENT");
      return { mtimeMs: d.mtime };
    },
    rename: async (a: string, b: string) => {
      const d = dirs.get(parent(a));
      if (!d || !d.files.has(path.basename(a)) || parent(a) !== parent(b)) throw fsError("ENOENT");
      d.files.delete(path.basename(a));
      d.files.add(path.basename(b));
      touch(parent(a));
    },
    unlink: async (p: string) => {
      const d = dirs.get(parent(p));
      if (!d || !d.files.delete(path.basename(p))) throw fsError("ENOENT");
      touch(parent(p));
    },
    rmdir: async (p: string) => {
      const d = dirs.get(p);
      if (!d) throw fsError("ENOENT");
      if (d.files.size) throw fsError("ENOTEMPTY");
      dirs.delete(p);
    },
    rmrf: async (p: string) => void dirs.delete(p),
  };
  return { dirs, io };
}

/** Waiters poll with a real 1 ms pause and a frozen clock (tests move the clock themselves). */
const patient: Partial<LockIo> = { sleep: () => new Promise((r) => setTimeout(r, 1)), random: () => 0 };
/** A clock that only moves when a caller sleeps. */
const sleepClock = (clock: { t: number }): Partial<LockIo> => ({
  now: () => clock.t,
  sleep: async (ms) => {
    clock.t += ms;
    await new Promise((r) => setImmediate(r));
  },
  random: () => 0,
});

/** A gate stops a caller's next call to one file operation until `release()`; `reached` settles once it is there. */
function gate() {
  let release!: () => void;
  let arrived!: () => void;
  const open = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (arrived = r));
  return { release, reached, wait: async () => (arrived(), open) };
}
const gated = <K extends keyof LockIo>(base: Partial<LockIo>, op: K, g: { wait: () => Promise<unknown> }): Partial<LockIo> => {
  const inner = base[op] as (...a: unknown[]) => Promise<unknown>;
  return { ...base, [op]: async (...a: unknown[]) => (await g.wait(), inner(...a)) };
};

/** The directory the lock lives in; it only has to exist, the in-memory file system does the rest. */
const D = tmp();
const ownerOf = (at: number, token: string) => `owner.${at}.${token}`;
const OLD = 0;
const NOW = 500_000; // well past 2 minutes after OLD

/** Counts how many callers are inside `fn` at once. */
const tracker = () => {
  const t = { inside: 0, max: 0, ran: 0 };
  return Object.assign(t, {
    enter: () => (t.max = Math.max(t.max, ++t.inside)),
    leave: () => (t.inside--, t.ran++),
  });
};

test("withLock: a waiter's takeover aimed at a stale holder cannot hit the fresh holder that replaced it", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "r.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set([ownerOf(OLD, "aaaa")]) }); // X: stale
  const io = { ...patient, ...m.io, now: () => clock.t };
  const t = tracker();
  // W reads the directory, decides to take over, and stops just before its rename.
  const g = gate();
  const wDone = withLock(D, "r", async () => (t.enter(), await tick(), t.leave()), gated(io, "rename", g));
  await g.reached;
  // X releases, and Y acquires the lock and stays inside.
  await m.io.unlink(path.join(lock, ownerOf(OLD, "aaaa")));
  await m.io.rmdir(lock);
  let leaveY!: () => void;
  const yLeaves = new Promise<void>((r) => (leaveY = r));
  let yIn!: () => void;
  const yEntered = new Promise<void>((r) => (yIn = r));
  const yDone = withLock(D, "r", async () => (t.enter(), yIn(), await yLeaves, t.leave()), io);
  await yEntered;
  // W's rename now names a file that is gone: it fails and Y stays the only holder.
  g.release();
  // A third caller Z cannot enter either.
  const zDone = withLock(D, "r", async () => (t.enter(), await tick(), t.leave()), io);
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(t.inside, 1, "only Y is inside");
  assert.equal(t.max, 1);
  assert.equal(m.dirs.get(lock)?.files.size, 1);
  leaveY();
  await Promise.all([wDone, yDone, zDone]);
  assert.equal(t.ran, 3);
  assert.equal(t.max, 1);
  assert.equal(m.dirs.has(lock), false);
});

test("withLock: two waiters taking over one stale holder at once: exactly one gets it", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "two.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set([ownerOf(OLD, "dead")]) });
  let takeovers = 0;
  let atRename = 0;
  let open!: () => void;
  const bothThere = new Promise<void>((r) => (open = r));
  const io: Partial<LockIo> = {
    ...patient,
    ...m.io,
    now: () => clock.t,
    rename: async (a, b) => {
      if (++atRename === 2) open();
      await bothThere; // both have read the stale holder and are about to take it over
      const r = await m.io.rename(a, b);
      takeovers++;
      return r;
    },
  };
  const t = tracker();
  const work = () => withLock(D, "two", async () => (t.enter(), await tick(), t.leave()), io);
  await Promise.all([work(), work()]);
  assert.equal(takeovers, 1, "the second rename found its source gone");
  assert.equal(t.ran, 2);
  assert.equal(t.max, 1);
});

test("withLock: a holder that was taken over releases without removing anything", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "o.lock");
  const io = { ...patient, ...m.io, now: () => clock.t };
  await withLock(D, "o", async () => {
    // Our file is replaced by another holder's, as a takeover would.
    const [mine] = await m.io.readdir(lock);
    await m.io.unlink(path.join(lock, mine));
    await m.io.writeFile(path.join(lock, ownerOf(NOW, "bbbb")));
  }, io);
  assert.deepEqual([...m.dirs.get(lock)!.files], [ownerOf(NOW, "bbbb")]);
});

test("withLock: an empty fresh lock directory (a crash before the owner write) is waited on, then removed once it is over 2 minutes old", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "e.lock");
  m.dirs.set(lock, { mtime: NOW, files: new Set() });
  let ran = false;
  const io = { ...m.io, ...sleepClock(clock) };
  await assert.rejects(withLock(D, "e", async () => void (ran = true), io), /Timed out waiting for/);
  assert.equal(ran, false);
  // The same directory, left more than 2 minutes ago.
  clock.t = NOW + 200_000;
  m.dirs.get(lock)!.mtime = NOW;
  await withLock(D, "e", async () => void (ran = true), io);
  assert.equal(ran, true);
  assert.equal(m.dirs.has(lock), false);
});

test("withLock: an older version's lock (a fresh empty directory) is respected", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "v.lock");
  m.dirs.set(lock, { mtime: NOW, files: new Set() });
  let ran = false;
  // The clock never advances: the turn cap ends the wait.
  const io = { ...m.io, now: () => clock.t, sleep: async () => {}, random: () => 0 };
  await assert.rejects(withLock(D, "v", async () => void (ran = true), io), /Timed out waiting for/);
  assert.equal(ran, false);
  assert.equal(m.dirs.has(lock), true, "the older version's lock was not removed");
});

test("withLock: a write that lands in someone else's new directory never gives two holders", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "w.lock");
  const t = tracker();
  const base = { ...patient, ...m.io, now: () => clock.t };
  // A makes the directory, then stops just before writing its owner file.
  const ga = gate();
  const aDone = withLock(D, "w", async () => (t.enter(), await tick(), t.leave()), gated(base, "writeFile", ga));
  await ga.reached;
  // A releaser's trailing rmdir removes A's still-empty directory.
  await m.io.rmdir(lock);
  // B makes a new directory and writes its owner file, then stops before reading the directory.
  const gb = gate();
  const bDone = withLock(D, "w", async () => (t.enter(), await tick(), t.leave()), gated(base, "readdir", gb));
  await gb.reached;
  assert.equal(m.dirs.get(lock)!.files.size, 1, "B's file is in the new directory");
  // A's delayed write lands in B's directory.
  ga.release();
  for (let i = 0; i < 5; i++) await tick();
  gb.release();
  await Promise.all([aDone, bDone]);
  assert.equal(t.ran, 2);
  assert.equal(t.max, 1);
  assert.equal(m.dirs.has(lock), false);
});

test("withLock: a rename that always fails ends in a timeout, with a clock that moves and with one that never does", async () => {
  for (const moving of [true, false]) {
    const clock = { t: NOW };
    const m = memFs(clock);
    const lock = path.join(D, "f.lock");
    m.dirs.set(lock, { mtime: OLD, files: new Set([ownerOf(OLD, "dead")]) });
    let renames = 0;
    const io: Partial<LockIo> = {
      ...m.io,
      ...(moving ? sleepClock(clock) : { now: () => clock.t, sleep: async () => {}, random: () => 0 }),
      rename: async () => {
        renames++;
        throw fsError("EPERM");
      },
    };
    let ran = false;
    await assert.rejects(withLock(D, "f", async () => void (ran = true), io), /Timed out waiting for/);
    assert.equal(ran, false);
    assert.ok(renames > 1, "it kept trying until the limit");
    assert.equal(m.dirs.get(lock)!.files.size, 1, "the stale holder's file is still there");
  }
});

test("withLock: two crashed claimants' files and unknown leftovers are cleaned up once old", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "c.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set([ownerOf(OLD, "aa"), ownerOf(OLD + 1, "bb")]) });
  const io = { ...m.io, ...sleepClock(clock) };
  let ran = 0;
  await withLock(D, "c", async () => void ran++, io);
  // The round-2 format (a file called "owner"): only the last-resort branch removes it, and only when old.
  m.dirs.set(lock, { mtime: OLD, files: new Set(["owner"]) });
  await withLock(D, "c", async () => void ran++, io);
  assert.equal(ran, 2);
  assert.equal(m.dirs.has(lock), false);
});

test("withLock: a normal run removes its lock, and a throwing fn still releases it", async () => {
  const dir = tmp();
  await assert.rejects(withLock(dir, "t", async () => Promise.reject(new Error("boom"))), /boom/);
  assert.deepEqual(readdirSync(dir), []);
  await withLock(dir, "t", async () => {
    assert.equal(readdirSync(path.join(dir, "t.lock")).length, 1);
  });
  assert.deepEqual(readdirSync(dir), []);
});

test("withLock: 25 concurrent callers in one process never overlap and lose no update", async () => {
  const dir = tmp();
  const file = path.join(dir, "counter.txt");
  writeFileSync(file, "0");
  const t = tracker();
  const short = { sleep: () => new Promise((r) => setTimeout(r, 3)) };
  await Promise.all(
    Array.from({ length: 25 }, () =>
      withLock(dir, "counter", async () => {
        t.enter();
        const n = Number(await readFile(file, "utf8"));
        await tick();
        await writeFile(file, String(n + 1));
        t.leave();
      }, short),
    ),
  );
  assert.equal(readFileSync(file, "utf8"), "25");
  assert.equal(t.max, 1);
  assert.deepEqual(readdirSync(dir), ["counter.txt"]);
});

test("withLock: 4 processes taking the same lock 25 times each lose no update", async () => {
  const dir = tmp();
  writeFileSync(path.join(dir, "counter.txt"), "0");
  const child = fileURLToPath(new URL("./fixtures/lock-child.ts", import.meta.url));
  const runs = Array.from(
    { length: 4 },
    () =>
      new Promise<void>((resolve, reject) => {
        const p = spawn(process.execPath, ["--import", "tsx", child, dir, "25"], { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        p.stderr.on("data", (d) => (err += d));
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err}`))));
      }),
  );
  await Promise.all(runs);
  assert.equal(readFileSync(path.join(dir, "counter.txt"), "utf8"), "100");
  assert.deepEqual(readdirSync(dir), ["counter.txt"]);
});

test("writeFileAtomic: a failed write removes its temp file", async () => {
  const dir = tmp();
  const target = path.join(dir, "missing-dir", "f.json");
  await assert.rejects(writeFileAtomic(target, "x"));
  const file = path.join(dir, "f.json");
  await writeFileAtomic(file, "ok");
  assert.equal(readFileSync(file, "utf8"), "ok");
  assert.deepEqual(readdirSync(dir), ["f.json"]);
});

test("taste store: many concurrent updates leave a valid file with every update applied", async () => {
  const home = tmp();
  const store = createTasteStore({ home });
  const make = (i: number): TasteEntry => ({ id: `c${i}`, path: path.join(home, `c${i}.mp4`), source: "agent", createdAt: new Date(1_000_000 + i).toISOString() });
  const n = 15;
  await Promise.all(Array.from({ length: n }, (_, i) => store.add([make(i)])));
  const entries = parseTasteFile(await readFile(path.join(home, "taste.json"), "utf8"));
  assert.deepEqual(entries.map((e) => e.id).sort(), Array.from({ length: n }, (_, i) => `c${i}`).sort());
  assert.deepEqual(readdirSync(home).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock")), []);
});
