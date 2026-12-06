import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withLock, writeFileAtomic, type LockIo } from "../src/lock.js";
import { createTasteStore, parseTasteFile, type TasteEntry } from "../src/taste.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "clipsfarm-lock-"));
const enoent = () => Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
const tick = () => new Promise((r) => setTimeout(r, 2));

test("withLock: a stat that fails because the lock was just released retries instead of deleting the new holder's lock", async () => {
  const dir = tmp();
  const lock = path.join(dir, "x.lock");
  // Someone else holds the lock when we arrive.
  mkdirSync(lock);
  writeFileSync(path.join(lock, "owner"), "first");
  let thirdPartyHolds = false;
  let statCalls = 0;
  const io: Partial<LockIo> = {
    // Our stat loses the race: the first holder released, then a third process took the lock, and our stat reports ENOENT.
    stat: async (p) => {
      if (++statCalls === 1) {
        await rm(lock, { recursive: true, force: true });
        await mkdir(lock);
        await writeFile(path.join(lock, "owner"), "third");
        thirdPartyHolds = true;
        throw enoent();
      }
      return stat(p);
    },
    // The third process finishes the next time we wait.
    sleep: async () => {
      await rm(lock, { recursive: true, force: true });
      thirdPartyHolds = false;
    },
  };
  let heldWhileInside: boolean | undefined;
  await withLock(dir, "x", async () => {
    heldWhileInside = thirdPartyHolds;
  }, io);
  assert.equal(heldWhileInside, false, "we only got in after the third process let go");
  assert.equal(existsSync(lock), false);
});

test("withLock: two waiters on one stale lock never run at the same time", async () => {
  const dir = tmp();
  const lock = path.join(dir, "s.lock");
  mkdirSync(lock);
  writeFileSync(path.join(lock, "owner"), "dead");
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  let inside = 0;
  let maxInside = 0;
  let ran = 0;
  const work = () =>
    withLock(dir, "s", async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      await tick();
      await tick();
      inside--;
      ran++;
    }, { sleep: tick });
  await Promise.all([work(), work(), work()]);
  assert.equal(ran, 3);
  assert.equal(maxInside, 1);
  assert.deepEqual(readdirSync(dir), []);
});

test("withLock: two waiters that both saw the stale lock before either moved it still take turns", async () => {
  const dir = tmp();
  const lock = path.join(dir, "b.lock");
  mkdirSync(lock);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  // Both waiters' first stat answers "stale" only once both have asked, so both then try to take the lock over.
  let asked = 0;
  let open!: () => void;
  const bothAsked = new Promise<void>((r) => (open = r));
  const io: Partial<LockIo> = {
    stat: async (p) => {
      if (++asked <= 2) {
        if (asked === 2) open();
        await bothAsked;
        return { mtimeMs: old.getTime() };
      }
      return stat(p);
    },
    sleep: tick,
  };
  let inside = 0;
  let maxInside = 0;
  const work = () =>
    withLock(dir, "b", async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      await tick();
      await tick();
      inside--;
    }, io);
  await Promise.all([work(), work()]);
  assert.equal(maxInside, 1);
  assert.deepEqual(readdirSync(dir), []);
});

test("withLock: release leaves a lock alone when someone else owns it by then", async () => {
  const dir = tmp();
  const lock = path.join(dir, "o.lock");
  await withLock(dir, "o", async () => {
    // Our lock was taken over (say we ran past the staleness limit) and another process now holds it.
    await rm(lock, { recursive: true, force: true });
    await mkdir(lock);
    await writeFile(path.join(lock, "owner"), "someone-else");
  });
  assert.equal(readFileSync(path.join(lock, "owner"), "utf8"), "someone-else");
});

test("withLock: a normal run removes its lock, and a throwing fn still releases it", async () => {
  const dir = tmp();
  await assert.rejects(withLock(dir, "t", async () => Promise.reject(new Error("boom"))), /boom/);
  assert.deepEqual(readdirSync(dir), []);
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
