import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createClip, createClips, descriptionText, exec, formatTime, parseTime, type ClipJob } from "../src/core.js";

for (const [name, value, message] of [
  ["CLIPSWARM_CONCURRENCY", "0", "a positive integer"],
  ["CLIPSWARM_MAX_CLIP_SEC", "NaN", "a finite number greater than 0"],
  ["CLIPSWARM_RETRIES", "-1", "a non-negative integer"],
] as const) {
  test(`${name} rejects invalid values with a clear startup error`, () => {
    const env = { ...process.env, [name]: value };
    delete env[name.replace(/^CLIPSWARM_/, "CLIPSFARM_")];
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", "await import('./src/core.ts')"],
      { cwd: process.cwd(), encoding: "utf8", env },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${name} must be ${message}`));
  });
}

test("new clipsfarm settings take precedence over legacy clipswarm settings", () => {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", "const { createClip } = await import('./src/core.ts'); console.log((await createClip({url:'https://youtu.be/x',start:0,end:2}, '/tmp')).error)"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, CLIPSFARM_MAX_CLIP_SEC: "1", CLIPSWARM_MAX_CLIP_SEC: "10" },
    },
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /max is 1s/);
});

test("parseTime accepts seconds and timestamps", () => {
  assert.equal(parseTime(83), 83);
  assert.equal(parseTime("83"), 83);
  assert.equal(parseTime("1:23"), 83);
  assert.equal(parseTime("1:01:23.5"), 3683.5);
  assert.throws(() => parseTime("1:xx"));
});

test("formatTime pads and round-trips", () => {
  assert.equal(formatTime(8.93), "0:08.93");
  assert.equal(formatTime(848.93), "14:08.93");
  assert.equal(formatTime(3683), "1:01:23");
  assert.equal(formatTime(59.999), "1:00");
  for (const t of [0, 5, 83, 3683.5]) assert.equal(parseTime(formatTime(t)), t);
});

test("createClip rejects bad ranges without touching the network", async () => {
  const r = await createClip({ url: "https://youtu.be/x", start: "5:00", end: "4:00" }, "/tmp");
  assert.equal(r.ok, false);
  assert.match(r.error!, /must be after/);
  const long = await createClip({ url: "https://youtu.be/x", start: 0, end: 99999 }, "/tmp");
  assert.match(long.error!, /max is/);
});

import { parsePlaylist, resolveLiveTime } from "../src/core.js";

const PLAYLIST = `#EXTM3U
#EXT-X-TARGETDURATION:5
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-PROGRAM-DATE-TIME:2026-10-08T00:00:00.000+00:00
#EXTINF:5.0,
https://example.com/seg100.ts
#EXTINF:5.0,
https://example.com/seg101.ts
#EXTINF:5.0,
https://example.com/seg102.ts
`;

test("parsePlaylist tracks sequence numbers, offsets and wall clock", () => {
  const segs = parsePlaylist(PLAYLIST);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs.map((s) => s.seq), [100, 101, 102]);
  assert.deepEqual(segs.map((s) => s.start), [0, 5, 10]);
  assert.equal(new Date(segs[2].pdt!).toISOString(), "2026-10-08T00:00:10.000Z");
});

test("negative times parse as offsets", () => {
  assert.equal(parseTime("-1:30"), -90);
  assert.equal(parseTime(-5), -5);
});

test("resolveLiveTime handles now, negative offsets and ISO times", () => {
  const segs = parsePlaylist(PLAYLIST);
  assert.equal(resolveLiveTime("now", segs), 15);
  assert.equal(resolveLiveTime(-10, segs), 5);
  assert.equal(resolveLiveTime("-0:05", segs), 10);
  assert.equal(resolveLiveTime("2026-10-08T00:00:07Z", segs), 7);
  assert.throws(() => resolveLiveTime(30, segs), /negative offsets/);
});

import { buildCaptionFrames, fitText, renderCaption, renderHeader } from "../src/viral.js";
import opentype from "opentype.js";
import { readFileSync } from "node:fs";

test("glyph paths never contain NaN (opentype.js 2.0 regression)", () => {
  const b = readFileSync(new URL("../assets/fonts/Montserrat-Black.ttf", import.meta.url));
  const f = opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const t = "Steve Jobs' best advice QWERTYUIOPASDFGHJKLZXCVBNM?!.,0123456789";
  for (let x = 0; x < 1000; x += 13.7) for (const size of [44, 64, 84]) assert.ok(!f.getPath(t, x, 120, size).toPathData(2).includes("NaN"));
});

test("header and caption render to PNG", () => {
  const h = renderHeader("Steve Jobs' best advice in 30 seconds");
  assert.equal(h.png.subarray(1, 4).toString(), "PNG");
  assert.ok(h.height > 100 && h.height < 500);
  assert.equal(renderCaption(["STAY", "HUNGRY"], 1, "#FFE600").subarray(1, 4).toString(), "PNG");
});

test("fitText shrinks long text and truncates past maxLines", () => {
  const short = fitText("Short hook", 900, 3, 72, 44);
  assert.equal(short.size, 72);
  const long = fitText("word ".repeat(80).trim(), 900, 3, 72, 44);
  assert.equal(long.lines.length, 3);
  assert.ok(long.lines[2].endsWith("…"));
});

test("caption frames: chunks of <=3 words, one frame per word, in order", () => {
  const words = "so stay hungry. stay foolish and thank you".split(" ").map((text, i) => ({ start: i * 0.4, end: i * 0.4 + 0.35, text }));
  const frames = buildCaptionFrames(words, 10);
  assert.equal(frames.length, words.length);
  assert.ok(frames.every((f) => f.words.length <= 3 && f.end > f.start));
  assert.deepEqual(frames[2].words, ["SO", "STAY", "HUNGRY."]); // breaks after punctuation
  for (let i = 1; i < frames.length; i++) assert.ok(frames[i].start >= frames[i - 1].start);
});

import { limiter } from "../src/core.js";

test("limiter never runs more than its max at once", async () => {
  let active = 0;
  let peak = 0;
  const max = Number(process.env.CLIPSWARM_CONCURRENCY ?? 0) || (limiter as unknown as { max: number }).max;
  await Promise.all(
    Array.from({ length: 40 }, () =>
      limiter.run(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        active--;
      }),
    ),
  );
  assert.ok(peak <= max, `peak ${peak} > max ${max}`);
});

import { computeLayout } from "../src/viral.js";

test("layout never crops: the whole frame fits in 1080x1920 at its own aspect ratio", () => {
  for (const [w, h] of [[1920, 1080], [1280, 720], [1080, 1920], [720, 1280], [1080, 1080], [640, 480], [2560, 1080], [600, 1400]]) {
    for (const headerH of [0, 285]) {
      const l = computeLayout(w, h, headerH, 360);
      assert.ok(l.fgW <= 1080 && l.fgH <= 1920, `${w}x${h} overflows`);
      assert.ok(l.videoX >= 0 && l.videoTop >= 0 && l.videoX + l.fgW <= 1080 && l.videoTop + l.fgH <= 1920, `${w}x${h} off-canvas`);
      assert.ok(Math.abs(l.fgW / l.fgH - w / h) < 0.01, `${w}x${h} distorted`);
      assert.ok(l.fgW === 1080 || l.fgH === 1920, `${w}x${h} not as large as possible`);
    }
  }
});

test("widescreen: header above the video, captions below, nothing overlapping", () => {
  const l = computeLayout(1920, 1080, 285, 360);
  assert.equal(l.fgW, 1080);
  assert.ok(l.headerY + 285 <= l.videoTop);
  assert.ok(l.captionY >= l.videoTop + l.fgH);
  assert.ok(l.captionY + 360 <= 1920);
});

import { resolveCommand } from "../src/core.js";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("resolveCommand finds executables on PATH (incl. Windows .cmd shims) without `which`", () => {
  const dir = mkdtempSync(join(tmpdir(), "clipsfarm-bin-"));
  const name = process.platform === "win32" ? "fakebin.cmd" : "fakebin";
  writeFileSync(join(dir, name), process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
  chmodSync(join(dir, name), 0o755);
  const saved = process.env.PATH;
  try {
    process.env.PATH = dir;
    assert.equal(resolveCommand("fakebin")?.toLowerCase(), join(dir, name).toLowerCase());
    assert.equal(resolveCommand("definitely-not-installed-xyz"), undefined);
  } finally {
    process.env.PATH = saved;
  }
});

import { dropNonSpeech } from "../src/viral.js";

test("dropNonSpeech removes multi-token whisper markers", () => {
  const ws = ["(upbeat", "music)", ">>", "Hello", "[BLANK_AUDIO]", "there", "♪♪", "(laughs)", "friend."].map((text, i) => ({ start: i, end: i + 1, text }));
  assert.deepEqual(dropNonSpeech(ws).map((w) => w.text), ["Hello", "there", "friend."]);
});

test("descriptionText appends a credit line built from the video's metadata", () => {
  const job = { url: "https://youtu.be/abc123", start: 0, end: 10 };
  assert.equal(
    descriptionText("  Woody bets Wesley Snipes he can't dunk.  ", { job, videoTitle: "Hot   Ones", videoId: "abc123", videoChannel: "First We Feast", sourceStart: 754.6 }),
    'Woody bets Wesley Snipes he can\'t dunk.\n\nSource: "Hot Ones" by First We Feast https://www.youtube.com/watch?v=abc123&t=754s\n',
  );
  // Live clips link the stream without a timestamp; unknown videos fall back to the job URL.
  assert.match(descriptionText("x", { job, videoTitle: "Live", videoId: "abc123", live: { from: "t" }, sourceStart: 5 }), /watch\?v=abc123\n$/);
  assert.equal(descriptionText("x", { job }), "x\n\nSource: the original video https://youtu.be/abc123\n");
});

// ---------- one malformed job never sinks a batch ----------

test("createClips: jobs that are not shaped like jobs fail one by one and the rest still run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clipsfarm-batch-"));
  // The last job is valid but has an end before its start: it is refused before any network call.
  const results = await createClips([null, undefined, 7, { start: 0, end: 5 }, { url: "https://youtu.be/x", start: 10, end: 5 }] as unknown as ClipJob[], dir);
  assert.equal(results.length, 5);
  for (const r of results.slice(0, 4)) {
    assert.equal(r.ok, false);
    assert.match(r.error!, /must be an object with a string "url"/);
    assert.equal(typeof r.job, "object");
    assert.equal(typeof r.job.url, "string");
  }
  assert.equal(results[4].ok, false);
  assert.equal(results[4].job.url, "https://youtu.be/x");
  assert.doesNotMatch(results[4].error!, /must be an object/, "a well-formed job still goes through the normal path");
});

test("createClips: a job with a wrongly typed field fails alone, before anything is downloaded, and the good job still runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clipsfarm-batch-types-"));
  const url = "https://youtu.be/x";
  const bad = [
    { url, start: 1, end: 5, description: 42 },
    { url, start: 1, end: 5, title: ["x"] },
    { url, start: 1, end: 5, label: {} },
    { url, start: 1, end: 5, accent: 1 },
    { url, start: 1, end: 5, background: true },
    { url, start: 1, end: 5, layout: 2 },
    { url, start: 1, end: 5, style: 3 },
    { url, start: 1, end: 5, corrections: "open ai" },
    { url, start: { s: 1 }, end: 5 },
    { url, start: 1, end: null },
  ];
  // The last job is well typed but its end is before its start: refused before any network call.
  const good = { url, start: 10, end: 5, description: "fine" };
  const results = await createClips([...bad, good] as unknown as ClipJob[], dir);
  assert.equal(results.length, bad.length + 1);
  const names = ["description", "title", "label", "accent", "background", "layout", "style", "corrections", "start", "end"];
  bad.forEach((_, i) => {
    assert.equal(results[i].ok, false);
    assert.match(results[i].error!, new RegExp(`"${names[i]}" must be`));
    assert.equal(results[i].elapsedMs, 0, "refused before any work");
  });
  assert.equal(results[bad.length].ok, false);
  assert.match(results[bad.length].error!, /must be after/, "the good job went through the normal path");
});

test("createClip: an exception inside a job becomes a failed result, never a rejection", async () => {
  // The second read of `style` (inside the cut, after the type guard) throws, standing in for an unexpected bug.
  let reads = 0;
  const job = {
    url: "https://youtu.be/x",
    start: 0,
    end: 5,
    get style() {
      if (++reads > 1) throw new Error("unexpected failure inside the cut");
      return "plain";
    },
  } as unknown as ClipJob;
  const dir = mkdtempSync(join(tmpdir(), "clipsfarm-net-"));
  const results = await createClips([job, { url: "https://youtu.be/x", start: 10, end: 5 }], dir);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].error, "unexpected failure inside the cut");
  assert.equal(typeof results[0].elapsedMs, "number");
  assert.match(results[1].error!, /must be after/);
  reads = 0;
  const direct = await createClip(job, dir);
  assert.equal(direct.ok, false);
});

test("exec: a child that ignores SIGTERM is killed after the grace period and the call fails with timedOut", { skip: process.platform === "win32" }, async () => {
  const t0 = Date.now();
  await assert.rejects(
    exec(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], 300, 150),
    (e: Error & { timedOut?: boolean }) => e.timedOut === true && /timed out after/.test(e.message),
  );
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test("exec: after the time limit a grandchild holding the pipes does not keep the call open", { skip: process.platform === "win32" }, async () => {
  // Skipped on Windows: killing and signalling child processes works differently there, so the timing would not mean the same thing.
  const pidFile = join(mkdtempSync(join(tmpdir(), "clipsfarm-exec-")), "grandchild.pid");
  // The child starts a grandchild that inherits its stdout and stderr and lives for 3 s, records its pid, and then idles.
  const child = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' });",
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
    "setInterval(() => {}, 1000);",
  ].join(" ");
  const t0 = Date.now();
  try {
    await assert.rejects(exec(process.execPath, ["-e", child], 400, 100), (e: Error & { timedOut?: boolean }) => e.timedOut === true);
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms, the grandchild lives for 3000 ms`);
    assert.ok(Number(readFileSync(pidFile, "utf8")) > 0, "the grandchild had started before the limit");
  } finally {
    // Kill the grandchild whatever happened.
    try {
      process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {
      /* not started, or already gone */
    }
  }
});

test("exec: a child that finishes in time is not touched by the time limit", async () => {
  assert.equal(await exec(process.execPath, ["-e", "process.stdout.write('ok')"], 5000, 10), "ok");
});

test("clipsfarm batch with a null entry prints the null entry as a failure and still runs the next job", () => {
  const dir = mkdtempSync(join(tmpdir(), "clipsfarm-batch-cli-"));
  const jobs = join(dir, "jobs.json");
  writeFileSync(jobs, JSON.stringify([null, { url: "https://youtu.be/x", start: 10, end: 5 }]));
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "batch", jobs, "--out", dir], { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, CLIPSFARM_HOME: dir } });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout.split("\n").filter((l) => l.startsWith("✗")).length, 2, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /TypeError|Cannot read/);
});

// ---------- round 5: cancellation end to end ----------

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { getEventListeners } from "node:events";
import { abandonOnAbort, killTree, withRetry, ytdlp } from "../src/core.js";
import { isYtdlpBreakage } from "../src/tools.js";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const limiterInternals = limiter as unknown as { max: number; active: number; queue: unknown[] };
const isAbortError = (e: unknown) => (e as Error)?.name === "AbortError";

test("Semaphore: a queued caller whose signal aborts leaves the queue and never runs; the next caller still gets the slot", async () => {
  const max = limiterInternals.max;
  const gates: (() => void)[] = [];
  const holders = Array.from({ length: max }, () => limiter.run(() => new Promise<void>((r) => gates.push(r))));
  assert.equal(limiterInternals.active, max);
  const ac = new AbortController();
  const ran: string[] = [];
  const a = limiter.run(async () => void ran.push("a"), ac.signal);
  const b = limiter.run(async () => void ran.push("b"));
  const rejectedA = assert.rejects(a, isAbortError);
  assert.equal(limiterInternals.queue.length, 2);
  ac.abort();
  await rejectedA;
  assert.equal(limiterInternals.queue.length, 1, "the cancelled caller left the queue");
  gates.shift()!(); // one slot frees: it goes to b, not to the cancelled a
  await b;
  assert.deepEqual(ran, ["b"]);
  gates.forEach((g) => g());
  await Promise.all(holders);
  assert.equal(limiterInternals.active, 0, "no slot leaked");
  const t0 = Date.now();
  assert.equal(await limiter.run(async () => "ok"), "ok");
  assert.ok(Date.now() - t0 < 200, "a new job starts at once");
});

test("Semaphore: an already-aborted signal rejects at once without calling fn, and a slot handed over just before an abort is used", async () => {
  let called = false;
  await assert.rejects(limiter.run(async () => void (called = true), AbortSignal.abort()), isAbortError);
  assert.equal(called, false);
  assert.equal(limiterInternals.active, 0);

  const max = limiterInternals.max;
  const gates: (() => void)[] = [];
  const holders = Array.from({ length: max }, () => limiter.run(() => new Promise<void>((r) => gates.push(r))));
  const ac = new AbortController();
  let ranW = false;
  const w = limiter.run(async () => void (ranW = true), ac.signal);
  gates.shift()!(); // the slot is handed to w in the same turn ...
  await pause(0);
  ac.abort(); // ... so aborting now is fn's business, not the queue's
  await w;
  assert.equal(ranW, true);
  gates.forEach((g) => g());
  await Promise.all(holders);
  assert.equal(limiterInternals.active, 0, "active did not drift");
});

test("exec: an already-aborted signal never spawns", async () => {
  await assert.rejects(
    exec("clipsfarm-no-such-program", [], undefined, undefined, AbortSignal.abort()),
    (e: Error & { aborted?: boolean }) => e.aborted === true && e.message === "clipsfarm-no-such-program was cancelled",
  );
});

/** Waits for a file to appear (a child's "I am ready" signal). */
async function appears(file: string): Promise<void> {
  for (let i = 0; i < 200 && !existsSync(file); i++) await pause(25);
  assert.ok(existsSync(file), `${file} never appeared`);
}

test("exec: aborting a child that ignores SIGTERM kills it after the grace period and rejects with aborted", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "clipsfarm-exec-abort-"));
  const pidFile = join(dir, "child.pid");
  const script = `process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(()=>{},1000)`;
  const ac = new AbortController();
  const run = exec(process.execPath, ["-e", script], undefined, 150, ac.signal);
  const outcome = run.then(
    () => assert.fail("it should reject"),
    (e: Error & { aborted?: boolean }) => e,
  );
  let pid = 0;
  try {
    await appears(pidFile);
    pid = Number(readFileSync(pidFile, "utf8"));
    const t0 = Date.now();
    ac.abort();
    const e = await outcome;
    assert.equal(e.aborted, true);
    assert.equal(e.message, `${process.execPath} was cancelled`);
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    assert.throws(() => process.kill(pid, 0), "the child is gone when the call has settled");
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone already */
    }
  }
});

test("exec: a child that exits at once while a grandchild holds the pipes is not waited for past the time limit", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "clipsfarm-exec-exited-"));
  const pidFile = join(dir, "grandchild.pid");
  const child = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'inherit' });",
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
    "g.unref();",
  ].join(" ");
  const t0 = Date.now();
  try {
    await assert.rejects(exec(process.execPath, ["-e", child], 200, 100), (e: Error & { timedOut?: boolean }) => e.timedOut === true);
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms; the grandchild holds the pipes for 2000 ms`);
  } finally {
    try {
      process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {
      /* not started, or already gone */
    }
  }
});

test("exec: the abort listener is removed when the call settles", async () => {
  const ac = new AbortController();
  assert.equal(await exec(process.execPath, ["-e", "process.stdout.write('ok')"], undefined, undefined, ac.signal), "ok");
  assert.equal(getEventListeners(ac.signal, "abort").length, 0);
  await assert.rejects(exec(process.execPath, ["-e", "process.exit(3)"], undefined, undefined, ac.signal), /exited 3/);
  assert.equal(getEventListeners(ac.signal, "abort").length, 0, "also after a failure");
});

test("withRetry: no further attempt and no back-off wait once the signal has aborted", async () => {
  const ac = new AbortController();
  let attempts = 0;
  const t0 = Date.now();
  await assert.rejects(
    withRetry(async () => {
      attempts++;
      ac.abort();
      throw new Error("boom");
    }, ac.signal),
    /boom/,
  );
  assert.equal(attempts, 1);
  assert.ok(Date.now() - t0 < 300, "no back-off wait");

  // Aborted during the back-off wait: the wait ends and the last error is thrown.
  const ac2 = new AbortController();
  let attempts2 = 0;
  const t1 = Date.now();
  const run = withRetry(async () => {
    attempts2++;
    throw new Error("again");
  }, ac2.signal);
  const rejected = assert.rejects(run, /again/);
  await pause(50);
  ac2.abort();
  await rejected;
  assert.equal(attempts2, 1);
  assert.ok(Date.now() - t1 < 600, `took ${Date.now() - t1} ms; the first back-off is at least 1000 ms`);
});

test("ytdlp: a cancelled call fails at once and is not taken for YouTube breakage, so it never starts the self-repair", async () => {
  const e = await ytdlp(["-J", "https://example.invalid/"], undefined, AbortSignal.abort()).then(
    () => assert.fail("it should reject"),
    (err: Error & { aborted?: boolean }) => err,
  );
  assert.equal(e.aborted, true);
  assert.equal(e.message, "yt-dlp was cancelled");
  assert.equal(isYtdlpBreakage(e), false);
});

test("killTree sends the given signal to the child (and SIGTERM by default) on platforms other than Windows", { skip: process.platform === "win32" }, async () => {
  for (const [signal, expected] of [["SIGKILL", "SIGKILL"], [undefined, "SIGTERM"]] as const) {
    const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise<string | null>((resolve) => p.once("exit", (_code, sig) => resolve(sig)));
    await pause(50);
    killTree(p, signal);
    assert.equal(await exited, expected);
  }
});

// ---------- round 6 ----------

const abortSignalListeners = (s: AbortSignal) => getEventListeners(s, "abort").length;

test("abandonOnAbort: an abort while it may abandon rejects at once with the given error and leaves the work running", async () => {
  const ac = new AbortController();
  let finish!: (v: string) => void;
  const work = new Promise<string>((r) => (finish = r));
  const run = abandonOnAbort(work, ac.signal, () => true, () => Object.assign(new Error("cancelled"), { aborted: true }));
  assert.equal(abortSignalListeners(ac.signal), 1);
  ac.abort();
  await assert.rejects(run, (e: Error & { aborted?: boolean }) => e.message === "cancelled" && e.aborted === true);
  assert.equal(abortSignalListeners(ac.signal), 0, "the abort listener is removed");
  finish("late"); // the abandoned work finishes later: nothing happens
  await pause(5);
});

test("abandonOnAbort: an already-aborted signal rejects at once; so does one with no work in sight", async () => {
  await assert.rejects(abandonOnAbort(new Promise<never>(() => {}), AbortSignal.abort(), () => true, () => new Error("cancelled")), /^Error: cancelled$/);
});

test("abandonOnAbort: when it may not abandon, an abort changes nothing and the call settles with the work", async () => {
  const ac = new AbortController();
  let may = false;
  let finish!: (v: string) => void;
  const work = new Promise<string>((r) => (finish = r));
  const run = abandonOnAbort(work, ac.signal, () => may, () => new Error("cancelled"));
  let settled = false;
  run.then(() => (settled = true), () => (settled = true));
  ac.abort();
  await pause(10);
  assert.equal(settled, false, "still waiting for the work");
  finish("done");
  assert.equal(await run, "done");
  assert.equal(abortSignalListeners(ac.signal), 0);
  // Rejection of the work is passed on too.
  const ac2 = new AbortController();
  await assert.rejects(abandonOnAbort(Promise.reject(new Error("boom")), ac2.signal, () => false, () => new Error("cancelled")), /boom/);
  assert.equal(abortSignalListeners(ac2.signal), 0);
  // An already-aborted signal with may=false waits for the work as well.
  assert.equal(await abandonOnAbort(pause(5).then(() => "ok"), AbortSignal.abort(), () => false, () => new Error("cancelled")), "ok");
});

test("abandonOnAbort: without an abort it settles as the work does and leaves no listener; without a signal it returns the work itself", async () => {
  const ac = new AbortController();
  assert.equal(await abandonOnAbort(pause(5).then(() => 7), ac.signal, () => true, () => new Error("cancelled")), 7);
  assert.equal(abortSignalListeners(ac.signal), 0);
  const work = Promise.resolve(1);
  assert.equal(abandonOnAbort(work, undefined, () => true, () => new Error("cancelled")), work);
});

test("abandonOnAbort: work that rejects after it was abandoned is not an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const ac = new AbortController();
    let fail!: (e: Error) => void;
    const work = new Promise<string>((_, reject) => (fail = reject));
    const run = abandonOnAbort(work, ac.signal, () => true, () => new Error("cancelled"));
    ac.abort();
    await assert.rejects(run, /cancelled/);
    fail(new Error("late failure"));
    await pause(20);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("Semaphore: a waiter handed a slot in the same turn its signal aborts is cancelled: fn never runs and the slot moves on", async () => {
  const max = limiterInternals.max;
  const gates: (() => void)[] = [];
  const holders = Array.from({ length: max }, () => limiter.run(() => new Promise<void>((r) => gates.push(r))));
  const ac = new AbortController();
  // The queue takes the abort listener off at the moment it hands the slot over; abort right then, before the waiter resumes.
  const remove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.removeEventListener = ((...a: Parameters<typeof remove>) => {
    remove(...a);
    ac.abort();
  }) as typeof remove;
  let ran = false;
  const waiter = limiter.run(async () => void (ran = true), ac.signal);
  const rejected = assert.rejects(waiter, isAbortError);
  assert.equal(limiterInternals.queue.length, 1);
  gates.shift()!(); // a slot frees and is handed to the waiter, whose signal aborts in that same turn
  await rejected;
  assert.equal(ran, false, "fn never ran");
  assert.equal(abortSignalListeners(ac.signal), 0);
  gates.forEach((g) => g());
  await Promise.all(holders);
  assert.equal(limiterInternals.active, 0, "no slot leaked or lost");
  assert.equal(limiterInternals.queue.length, 0);
  const t0 = Date.now();
  assert.equal(await limiter.run(async () => "ok"), "ok");
  assert.ok(Date.now() - t0 < 200, "a later job gets a slot at once");
});

/** Runs `code` as a module in a child process (a bug that signals the process must not take the test runner with it). */
const inChild = (code: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
    detached: true, // its own process group: a signal sent to "the group" by a bug under test must not reach the test runner
  });

test("exec: a program that cannot be started, aborted in the same turn, is not signalled (and nor is clipsfarm itself); the call rejects with 'Failed to run'", { skip: process.platform === "win32" }, () => {
  const r = inChild(`
    const { exec } = await import("./src/core.ts");
    const ac = new AbortController();
    const run = exec("/clipsfarm/no/such/program", [], undefined, 50, ac.signal);
    ac.abort();
    try { await run; console.log("RESOLVED"); } catch (e) { console.log("REJECTED " + e.message + " | aborted=" + e.aborted); }
    await new Promise((r) => setTimeout(r, 150));
    console.log("ALIVE");
  `);
  assert.equal(r.signal, null, `the child process was killed by ${r.signal}`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /REJECTED Failed to run \/clipsfarm\/no\/such\/program/);
  assert.match(r.stdout, /ALIVE/);
});

test("killTree: a child that never started (no pid) is left alone", () => {
  let killed = 0;
  const fake = { pid: undefined, kill: () => void killed++ } as unknown as ChildProcess;
  killTree(fake);
  killTree(fake, "SIGKILL");
  assert.equal(killed, 0);
});

test(
  "ytdlp: an abort while the self-repair is stalled on its own version check rejects at once instead of waiting for it",
  { skip: process.platform === "win32" },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "clipsfarm-fake-ytdlp-"));
    try {
      // A fake yt-dlp: --help works, any real call fails with HTTP 403 (YouTube breakage, so the repair starts), and
      // --version, which the repair asks for, hangs for 2.5 s (then exits, so nothing is left behind).
      const fake = join(dir, "yt-dlp");
      writeFileSync(
        fake,
        `#!${process.execPath}
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a.includes("--help")) { console.log("usage"); process.exit(0); }
if (a.includes("--version")) { fs.writeFileSync(${JSON.stringify(join(dir, "version-started"))}, "1"); setTimeout(() => process.exit(0), 2500); }
else { console.error("ERROR: unable to download: HTTP Error 403: Forbidden"); process.exit(1); }
`,
      );
      chmodSync(fake, 0o755);
      const r = inChild(
        `
        import { existsSync } from "node:fs";
        const { ytdlp } = await import("./src/core.ts");
        const ac = new AbortController();
        const run = ytdlp(["-J", "https://example.invalid/"], undefined, ac.signal);
        for (let i = 0; i < 400 && !existsSync(${JSON.stringify(join(dir, "version-started"))}); i++) await new Promise((r) => setTimeout(r, 10));
        const t0 = Date.now();
        ac.abort();
        try { await run; console.log("RESOLVED"); } catch (e) { console.log("REJECTED " + e.message + " | aborted=" + e.aborted + " | after=" + (Date.now() - t0)); }
        process.exit(0);
      `,
        { CLIPSFARM_YTDLP: fake, CLIPSFARM_HOME: dir, CLIPSFARM_NO_AUTO_INSTALL: "1" },
      );
      assert.equal(r.status, 0, r.stderr);
      const m = /REJECTED yt-dlp was cancelled \| aborted=true \| after=(\d+)/.exec(r.stdout);
      assert.ok(m, `${r.stdout} ${r.stderr}`);
      assert.ok(Number(m[1]) < 1000, `it took ${m[1]} ms to give up; the version check alone takes 2500 ms`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
