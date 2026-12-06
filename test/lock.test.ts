import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
  const dirs = new Map<string, { mtime: number; files: Set<string>; fileMtimes?: Map<string, number> }>();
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
      if (d) return { mtimeMs: d.mtime };
      // A file: its own time if the test set one, else its directory's.
      const pd = dirs.get(parent(p));
      if (!pd || !pd.files.has(path.basename(p))) throw fsError("ENOENT");
      return { mtimeMs: pd.fileMtimes?.get(path.basename(p)) ?? pd.mtime };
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
    rmrf: async (p: string) => {
      if (dirs.delete(p)) return;
      dirs.get(parent(p))?.files.delete(path.basename(p)); // one entry inside a lock directory
    },
  };
  return { dirs, io };
}

/** Waiters poll with a real 1 ms pause and a frozen clock (tests move the clock themselves). */
const patient: Partial<LockIo> = { sleep: () => new Promise((r) => setTimeout(r, 1)), random: () => 0, alive: () => true };
/** A clock that only moves when a caller sleeps. */
const sleepClock = (clock: { t: number }): Partial<LockIo> => ({
  now: () => clock.t,
  sleep: async (ms) => {
    clock.t += ms;
    await new Promise((r) => setImmediate(r));
  },
  random: () => 0,
  alive: () => true,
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
const HOST = createHash("sha1").update(os.hostname()).digest("hex").slice(0, 8);
const OTHER_HOST = HOST === "ffffffff" ? "eeeeeeee" : "ffffffff";
/** An owner file's name. By default it belongs to ANOTHER host, so only its age decides (the 2 minute rule). */
const ownerOf = (at: number, rand: string, o: { pid?: number; host?: string } = {}) =>
  `owner.${at}.${o.pid ?? 4242}.${o.host ?? OTHER_HOST}.${rand.padStart(12, "0")}`;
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
  const io = { ...m.io, now: () => clock.t, sleep: async () => {}, random: () => 0, alive: () => true };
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
      ...(moving ? sleepClock(clock) : { now: () => clock.t, sleep: async () => {}, random: () => 0, alive: () => true }),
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
  // The round-2 format (a file called "owner"): only the unknown-entry branch removes it, and only when it is old.
  m.dirs.set(lock, { mtime: OLD, files: new Set(["owner"]) });
  await withLock(D, "c", async () => void ran++, io);
  assert.equal(ran, 2);
  assert.equal(m.dirs.has(lock), false);
});

test("withLock: two callers meeting an unknown old leftover: the second never removes the first's lock", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "u.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set(["owner"]), fileMtimes: new Map([["owner", OLD]]) });
  const removed: string[] = [];
  let atRmrf = 0;
  let bothAtRmrf!: () => void;
  const bothThere = new Promise<void>((r) => (bothAtRmrf = r));
  // Whichever caller takes the lock first is "the first": which of the two that is depends on real file timing.
  let holderIn!: () => void;
  const holderEntered = new Promise<void>((r) => (holderIn = r));
  let leaveHolder!: () => void;
  const holderLeaves = new Promise<void>((r) => (leaveHolder = r));
  const io: Partial<LockIo> = {
    ...patient,
    ...m.io,
    now: () => clock.t,
    rmrf: async (p) => {
      removed.push(p);
      const mine = ++atRmrf;
      if (mine === 2) bothAtRmrf();
      await bothThere; // both have decided the leftover is stale
      if (mine === 2) await holderEntered; // the second resumes only once the first holds the lock
      return m.io.rmrf(p);
    },
  };
  const t = tracker();
  let holders = 0;
  const body = async () => {
    t.enter();
    if (++holders === 1) {
      holderIn();
      await holderLeaves;
    } else await tick();
    t.leave();
  };
  const a = withLock(D, "u", body, io);
  const b = withLock(D, "u", body, io);
  await holderEntered;
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(t.inside, 1, "only the first is inside");
  assert.equal(m.dirs.get(lock)?.files.size, 1, "the first's lock is intact");
  assert.ok(removed.length >= 2);
  assert.ok(removed.every((p) => p === path.join(lock, "owner")), "only the unknown entry was ever removed, never the directory");
  leaveHolder();
  await Promise.all([a, b]);
  assert.equal(t.ran, 2);
  assert.equal(t.max, 1);
  assert.equal(m.dirs.has(lock), false);
});

test("withLock: a fresh unknown entry is waited on, not removed", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "uf.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set(["owner"]), fileMtimes: new Map([["owner", NOW - 1000]]) });
  let ran = false;
  await assert.rejects(withLock(D, "uf", async () => void (ran = true), { ...m.io, ...sleepClock(clock) }), /Timed out waiting for/);
  assert.equal(ran, false);
  assert.deepEqual([...m.dirs.get(lock)!.files], ["owner"]);
});

test("withLock: an owner file with an old time but a live process of this host is not taken over", async () => {
  const clock = { t: NOW }; // 500 s after OLD: far past 2 minutes, well under 30
  const m = memFs(clock);
  const lock = path.join(D, "live.lock");
  const theirs = ownerOf(OLD, "1", { pid: 777, host: HOST });
  m.dirs.set(lock, { mtime: OLD, files: new Set([theirs]) });
  const asked: number[] = [];
  const io: Partial<LockIo> = { ...m.io, ...sleepClock(clock), alive: (pid) => (asked.push(pid), true) };
  let ran = false;
  await assert.rejects(withLock(D, "live", async () => void (ran = true), io), /Timed out waiting for/);
  assert.equal(ran, false);
  assert.deepEqual([...m.dirs.get(lock)!.files], [theirs]);
  assert.ok(asked.length > 0 && asked.every((p) => p === 777));
});

test("withLock: an owner file of a dead process of this host is taken over at once, even a brand-new one", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "dead.lock");
  m.dirs.set(lock, { mtime: NOW, files: new Set([ownerOf(NOW, "2", { pid: 778, host: HOST })]) });
  const slept: number[] = [];
  const io: Partial<LockIo> = { ...m.io, now: () => clock.t, sleep: async (ms) => void slept.push(ms), random: () => 0, alive: (pid) => pid !== 778 };
  let ran = false;
  await withLock(D, "dead", async () => void (ran = true), io);
  assert.equal(ran, true);
  assert.deepEqual(slept, [], "no waiting");
  assert.equal(m.dirs.has(lock), false);
});

test("withLock: a live process of this host is taken over only after 30 minutes", async () => {
  const clock = { t: 30 * 60_000 - 3000 }; // the holder is 3 s short of 30 minutes
  const m = memFs(clock);
  const lock = path.join(D, "l30.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set([ownerOf(OLD, "3", { pid: 779, host: HOST })]) });
  const slept: number[] = [];
  // The first look finds the holder too young; each sleep moves the clock 5 s.
  const io: Partial<LockIo> = {
    ...m.io,
    now: () => clock.t,
    sleep: async (ms) => (slept.push(ms), (clock.t += 5000)),
    random: () => 0,
    alive: () => true,
  };
  let ran = false;
  await withLock(D, "l30", async () => void (ran = true), io);
  assert.equal(ran, true);
  assert.equal(slept.length, 1, "it waited once, then took over after the 30 minute mark");
});

test("withLock: another host's owner file follows the 2 minute rule, whatever its process id says", async () => {
  const clock = { t: 118_000 }; // the holder is 118 s old
  const m = memFs(clock);
  const lock = path.join(D, "oh.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set([ownerOf(OLD, "4", { pid: 780 })]) });
  const slept: number[] = [];
  const io: Partial<LockIo> = {
    ...m.io,
    now: () => clock.t,
    sleep: async (ms) => (slept.push(ms), (clock.t += 5000)),
    random: () => 0,
    alive: () => false, // not consulted for another host
  };
  let ran = false;
  await withLock(D, "oh", async () => void (ran = true), io);
  assert.equal(ran, true);
  assert.equal(slept.length, 1, "it waited at 118 s and took over at 123 s");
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

// ---------- round 5 ----------

test("withLock: an old unknown entry that cannot be removed makes the caller sleep between turns, then time out", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const lock = path.join(D, "u.lock");
  m.dirs.set(lock, { mtime: OLD, files: new Set(["owner"]) }); // the round-2 format: unknown, and old
  let sleeps = 0;
  let removals = 0;
  const io: Partial<LockIo> = {
    ...m.io,
    ...sleepClock(clock),
    sleep: async (ms) => {
      sleeps++;
      clock.t += ms;
      await new Promise((r) => setImmediate(r));
    },
    rmrf: async () => {
      removals++;
      throw fsError("EPERM");
    },
  };
  let ran = false;
  await assert.rejects(withLock(D, "u", async () => void (ran = true), io), /Timed out waiting for/);
  assert.equal(ran, false);
  assert.ok(removals > 1, "it kept trying to remove it");
  assert.ok(sleeps >= removals - 1 && sleeps > 50, `${sleeps} sleeps for ${removals} removal attempts: it must not spin`);
});

/** The windows flag is set explicitly: the tests mean the same on every platform. */
const winIo = (clock: { t: number }, m: ReturnType<typeof memFs>, windows: boolean, sleeps: { n: number }): Partial<LockIo> => ({
  ...m.io,
  ...sleepClock(clock),
  sleep: async (ms) => {
    sleeps.n++;
    clock.t += ms;
    await new Promise((r) => setImmediate(r));
  },
  windows,
});

test("withLock on Windows: EPERM from mkdir twice is waited out and the lock is taken", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const sleeps = { n: 0 };
  let tries = 0;
  const io = { ...winIo(clock, m, true, sleeps), mkdir: async (p: string) => (++tries <= 2 ? Promise.reject(fsError(["EPERM", "EACCES"][tries - 1])) : m.io.mkdir(p)) };
  let ran = false;
  await withLock(D, "w1", async () => void (ran = true), io);
  assert.equal(ran, true);
  assert.equal(tries, 3);
  assert.equal(sleeps.n, 2, "it slept between the busy turns");
});

test("withLock on Windows: a mkdir that always fails with EPERM ends with that error after the wait limit", async () => {
  const clock = { t: NOW };
  const m = memFs(clock);
  const sleeps = { n: 0 };
  const io = { ...winIo(clock, m, true, sleeps), mkdir: async () => Promise.reject(fsError("EBUSY")) };
  await assert.rejects(withLock(D, "w2", async () => {}, io), (e: Error & { code?: string }) => e.code === "EBUSY" && !/Timed out/.test(e.message));
  assert.ok(sleeps.n > 50, `${sleeps.n} sleeps`);
  assert.ok(clock.t - NOW >= 10_000, "it waited the full limit first");
});

test("withLock on Windows: EPERM from the owner-file write is waited out, and when it never stops it ends with that error", async () => {
  {
    const clock = { t: NOW };
    const m = memFs(clock);
    const sleeps = { n: 0 };
    let writes = 0;
    const io = { ...winIo(clock, m, true, sleeps), writeFile: async (p: string, t: string) => (++writes <= 2 ? Promise.reject(fsError("EPERM")) : m.io.writeFile(p)) };
    let ran = false;
    await withLock(D, "w3", async () => void (ran = true), io);
    assert.equal(ran, true);
    assert.equal(writes, 3);
    assert.equal(sleeps.n, 2);
    assert.equal(m.dirs.has(path.join(D, "w3.lock")), false, "the lock was released");
  }
  {
    const clock = { t: NOW };
    const m = memFs(clock);
    const sleeps = { n: 0 };
    const io = { ...winIo(clock, m, true, sleeps), writeFile: async () => Promise.reject(fsError("EPERM")) };
    await assert.rejects(withLock(D, "w4", async () => {}, io), (e: Error & { code?: string }) => e.code === "EPERM" && !/Timed out/.test(e.message));
    assert.ok(sleeps.n > 50, `${sleeps.n} sleeps`);
    assert.equal(m.dirs.has(path.join(D, "w4.lock")), false, "no empty lock directory was left behind");
  }
});

test("withLock off Windows: the first EPERM from mkdir or the owner write is thrown at once", async () => {
  for (const op of ["mkdir", "writeFile"] as const) {
    const clock = { t: NOW };
    const m = memFs(clock);
    const sleeps = { n: 0 };
    let calls = 0;
    const io = { ...winIo(clock, m, false, sleeps), [op]: async () => (calls++, Promise.reject(fsError("EPERM"))) };
    await assert.rejects(withLock(D, "w5", async () => {}, io), (e: Error & { code?: string }) => e.code === "EPERM");
    assert.equal(calls, 1);
    assert.equal(sleeps.n, 0);
  }
});
