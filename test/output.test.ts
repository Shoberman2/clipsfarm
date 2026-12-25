import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClipJob } from "../src/core.js";

// A fake yt-dlp first on PATH: `-J` describes the video in the URL, a download writes a file that says what was asked for.
// With `&broken=1` in the URL the download leaves unfinished files behind and fails.
const root = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-output-"));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = path.join(root, "bin");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "yt-dlp"),
  `#!${process.execPath}
const a = process.argv.slice(2);
const url = a[a.length - 1];
const id = new URL(url).searchParams.get("v");
if (a.includes("--version")) console.log("2026.12.01");
else if (a.includes("--help")) console.log("usage");
else if (a.includes("-J")) console.log(JSON.stringify({ id, title: "Same Title", channel: "C", duration: 600, ...(id === "live" ? { is_live: true, formats: [{ url: "http://fake/list", protocol: "m3u8", vcodec: "h264", acodec: "aac", height: 90 }] } : {}) }));
else {
  const { writeFileSync } = require("fs");
  const out = a[a.indexOf("-o") + 1];
  if (url.includes("broken")) {
    for (const f of [out, out + ".part", out.replace(/mp4$/, "f137.mp4")]) writeFileSync(f, "unfinished");
    process.exit(1);
  }
  // The same path written by two jobs at once would show up as one job's text.
  setTimeout(() => writeFileSync(out, id + " " + a[a.indexOf("--download-sections") + 1] + " " + a[a.indexOf("-f") + 1].match(/\\d+/)[0]), 50);
}
`,
);
chmodSync(path.join(bin, "yt-dlp"), 0o755);
process.env.CLIPSFARM_HOME = path.join(root, "home");
process.env.CLIPSFARM_RETRIES = "0";
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const { createClips, createClip, createViralClip } = await import("../src/core.js");
const { createRoundup } = await import("../src/roundup.js");
const { withLock } = await import("../src/lock.js");
const { withOutput } = await import("../src/output.js");

const skip = process.platform === "win32" && "the fake yt-dlp is a script";
const job = (v: string, start: string | number, end: string | number, extra: Partial<ClipJob> = {}): ClipJob => ({ url: `https://www.youtube.com/watch?v=${v}`, start, end, preview: false, ...extra });
const folder = (name: string) => path.join(root, name);
const clips = (dir: string) => Object.fromEntries(readdirSync(dir).filter((f) => !f.startsWith(".")).sort().map((f) => [f, readFileSync(path.join(dir, f), "utf8")]));
const names = (dir: string) => Object.keys(clips(dir));
const hidden = (dir: string) => readdirSync(dir).filter((f) => f.startsWith(".")).sort();
const RECORD = ".clipsfarm.json";
/** For the tests of naming alone: clip `clip` asks for the name "hook" in `dir`, and `write` stands in for the render. */
const hook = (dir: string, clip: string) => ({ dir, name: "hook", ending: ".mp4", clip, options: {} });
const write = (text: string) => async (file: string) => writeFileSync(file, text);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

test("names stay what they were when nothing clashes", { skip }, async () => {
  const dir = folder("plain");
  const r = await createClips([job("aaa", 60, 80), job("aaa", "1:40", "2:00", { label: "My Hook!" })], dir);
  assert.deepEqual(r.map((x) => path.basename(x.path!)), ["aaa-1-00-1-20.mp4", "my-hook.mp4"]);
});

test("different clips that ask for one name in a batch get their own files", { skip }, async () => {
  const dir = folder("batch");
  const r = await createClips([job("aaa", 60, 80, { label: "hook" }), job("bbb", 60, 80, { label: "hook" }), job("aaa", 90, 99, { label: "Hook" })], dir);
  assert.ok(r.every((x) => x.ok), JSON.stringify(r));
  assert.deepEqual(names(dir), ["hook.mp4", "hook_2.mp4", "hook_3.mp4"]);
  // Every result points at a file that holds that very clip.
  assert.deepEqual(r.map((x) => readFileSync(x.path!, "utf8")), ["aaa *60-80 1080", "bbb *60-80 1080", "aaa *90-99 1080"]);
});

test("labels with no Latin letters do not fall on one file", { skip }, async () => {
  const dir = folder("scripts");
  await createClips([job("aaa", 1, 9, { label: "日本語" }), job("bbb", 1, 9, { label: "русский" })], dir);
  assert.equal(names(dir).length, 2);
});

test("two versions of one moment in a batch are both kept, and each keeps its name when made again", { skip }, async () => {
  const dir = folder("versions");
  const jobs = [job("aaa", 10, 20, { label: "hook", maxHeight: 480 }), job("aaa", 10, 20, { label: "hook", maxHeight: 720 })];
  const first = await createClips(jobs, dir);
  const made = { [path.basename(first[0].path!)]: "aaa *10-20 480", [path.basename(first[1].path!)]: "aaa *10-20 720" };
  assert.deepEqual(names(dir), ["hook.mp4", "hook_2.mp4"]);
  assert.deepEqual(clips(dir), made);
  // Each again, alone, with the times and the link written another way: its own file, and the other one is left alone.
  for (const i of [1, 0]) {
    const again = await createClip({ ...jobs[i], url: "https://youtu.be/?v=aaa", start: "0:10", end: "0:20.0" }, dir);
    assert.equal(again.path, first[i].path);
    assert.deepEqual(clips(dir), made);
  }
  assert.deepEqual((await createClips([...jobs].reverse(), dir)).map((x) => x.path).reverse(), first.map((x) => x.path));
  assert.deepEqual(clips(dir), made);
});

test("a later run: a different clip gets a new name, the same clip replaces its own file", { skip }, async () => {
  const dir = folder("runs");
  const a = await createClip(job("aaa", "1:00", "1:20", { label: "hook" }), dir);
  const b = await createClip(job("bbb", 5, 9, { label: "hook" }), dir);
  assert.deepEqual([a, b].map((x) => path.basename(x.path!)), ["hook.mp4", "hook_2.mp4"]);
  // The same moment again, times written another way and another setting changed: a re-render.
  const redo = await createClip(job("aaa", 60, 80, { label: "hook", maxHeight: 480 }), dir);
  assert.equal(redo.path, a.path);
  assert.equal((await createClip(job("bbb", 5, 9, { label: "hook" }), dir)).path, b.path);
  assert.deepEqual(clips(dir), { "hook.mp4": "aaa *60-80 480", "hook_2.mp4": "bbb *5-9 1080" });
});

test("the same clip is the same moment to a tenth of a second", { skip }, async () => {
  const dir = folder("tenths");
  const make = async (start: number, end: number) => path.basename((await createClip(job("aaa", start, end, { label: "hook" }), dir)).path!);
  assert.equal(await make(60, 80), "hook.mp4");
  assert.equal(await make(60.04, 79.96), "hook.mp4");
  assert.equal(await make(60.1, 80), "hook_2.mp4");
  assert.equal(await make(60, 80.1), "hook_3.mp4");
});

test("a file without a record is never replaced", { skip }, async () => {
  const dir = folder("older");
  mkdirSync(dir);
  const old = { "hook.mp4": "made by an older clipsfarm", "hook_2.mp4": "mine" };
  for (const [f, text] of Object.entries(old)) writeFileSync(path.join(dir, f), text);
  for (let i = 0; i < 2; i++) {
    assert.equal(path.basename((await createClip(job("aaa", 60, 80, { label: "hook" }), dir)).path!), "hook_3.mp4");
    assert.deepEqual(clips(dir), { ...old, "hook_3.mp4": "aaa *60-80 1080" });
  }
});

test("a failed clip takes no name, and a deleted one gives it back", { skip }, async () => {
  const dir = folder("failed");
  assert.equal((await createClip(job("aaa&broken=1", 60, 80, { label: "hook" }), dir)).ok, false);
  assert.deepEqual(readdirSync(dir), []);
  const a = await createClip(job("aaa", 60, 80, { label: "hook" }), dir);
  assert.equal(path.basename(a.path!), "hook.mp4");
  rmSync(a.path!);
  assert.equal((await createClip(job("bbb", 60, 80, { label: "hook" }), dir)).path, a.path);
});

test("a re-render that fails leaves the old clip byte for byte, and nothing else", { skip }, async () => {
  const dir = folder("failed-again");
  const made = await createClip(job("aaa", 60, 80, { label: "hook" }), dir);
  const old = readFileSync(made.path!);
  const record = readFileSync(path.join(dir, RECORD));
  const kept = () => {
    assert.deepEqual(readdirSync(dir).sort(), [RECORD, "hook.mp4"]);
    assert.deepEqual(readFileSync(made.path!), old);
    assert.deepEqual(readFileSync(path.join(dir, RECORD)), record);
  };
  assert.equal((await createClip(job("aaa&broken=1", 60, 80, { label: "hook" }), dir)).ok, false);
  kept();
  // The download works and the step after it does not: the fake download is no video.
  if (hasFfmpeg) {
    assert.match((await createClip(job("aaa", 60, 80, { label: "hook", vertical: true }), dir)).error!, /ffmpeg exited/);
    kept();
  }
  // Whatever else a render leaves next to its file, folders too.
  const render = async (file: string) => {
    writeFileSync(file, "half");
    mkdirSync(`${file}.join-1`);
    writeFileSync(path.join(`${file}.join-1`, "part.mp4"), "half");
    throw new Error("no luck");
  };
  await assert.rejects(withOutput(hook(dir, "aaa"), render), /no luck/);
  kept();
});

test("a job that fails late takes nothing from a clip that was finished meanwhile", async () => {
  const dir = folder("late");
  // A second copy of the module is a second clipsfarm with the same process id, as in two containers that share a folder.
  const second = (await import(`${"../src/output.js"}?second`)) as typeof import("../src/output.js");
  let started!: () => void;
  let fail!: (e: Error) => void;
  const rendering = new Promise<void>((r) => (started = r));
  const failing = withOutput(hook(dir, "a"), () => new Promise((_, no) => ((fail = no), started())));
  await rendering;
  await second.withOutput(hook(dir, "b"), write("b"));
  fail(new Error("no luck"));
  await assert.rejects(failing, /no luck/);
  await withOutput(hook(dir, "c"), write("c"));
  assert.deepEqual(clips(dir), { "hook.mp4": "b", "hook_2.mp4": "c" });
  assert.deepEqual(hidden(dir), [RECORD]);
});

test("a clip goes back to its own file, also when an earlier name has come free", { skip }, async () => {
  const dir = folder("own");
  const b = job("bbb", 5, 9, { label: "hook" });
  const low = { ...b, maxHeight: 480 };
  await createClip(job("aaa", 60, 80, { label: "hook" }), dir);
  assert.equal(path.basename((await createClip(b, dir)).path!), "hook_2.mp4");
  await createClip(low, dir, new Set([path.join(dir, "hook_2.mp4")]));
  rmSync(path.join(dir, "hook.mp4"));
  // hook_2 holds this very job and hook_3 another version of the clip; hook is free.
  assert.equal(path.basename((await createClip(b, dir)).path!), "hook_2.mp4");
  assert.equal(path.basename((await createClip(low, dir)).path!), "hook_3.mp4");
  // A third version could stand for either of the two, so it replaces neither.
  assert.equal(path.basename((await createClip({ ...b, maxHeight: 720 }, dir)).path!), "hook.mp4");
  assert.deepEqual(clips(dir), { "hook.mp4": "bbb *5-9 720", "hook_2.mp4": "bbb *5-9 1080", "hook_3.mp4": "bbb *5-9 480" });
});

test("a missing or damaged record never costs a finished clip", async () => {
  const records = [undefined, "", '{"hook.mp4": {"cl', "null", "7", "[]", "[null]", "{}", '{"other.mp4": null}', '{"hook.mp4": null}', '{"hook.mp4": "x"}', '{"hook.mp4": {}}', '{"hook.mp4": {"clip": null, "job": 1}}'];
  for (const [i, damaged] of records.entries()) {
    const dir = folder(`damaged-${i}`);
    const index = path.join(dir, RECORD);
    await withOutput(hook(dir, "a"), write("a"));
    if (damaged === undefined) rmSync(index);
    else writeFileSync(index, damaged);
    for (const text of ["b", "b again"]) {
      assert.equal(path.basename(await withOutput(hook(dir, "b"), write(text))), "hook_2.mp4", damaged);
      assert.deepEqual(clips(dir), { "hook.mp4": "a", "hook_2.mp4": text }, damaged);
      // The record is whole again: it knows the new clip and nothing about the old file.
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(index, "utf8"))), ["hook_2.mp4"], damaged);
    }
    // Not even for the clip it holds.
    assert.equal(path.basename(await withOutput(hook(dir, "a"), write("a"))), "hook_3.mp4", damaged);
  }
});

test("a record that can't be saved does not fail a finished clip", { skip }, async () => {
  const dir = folder("no-record");
  mkdirSync(path.join(dir, RECORD), { recursive: true });
  assert.equal(path.basename((await createClip(job("aaa", 60, 80, { label: "hook" }), dir)).path!), "hook.mp4");
  assert.equal(path.basename((await createClip(job("aaa", 60, 80, { label: "hook" }), dir)).path!), "hook_2.mp4");
  assert.deepEqual(hidden(dir), [RECORD]);
});

test("the same version asked for twice in a batch does not take the file of another version", async () => {
  const dir = folder("twice");
  const batch = async (...heights: number[]) => {
    const taken = new Set<string>();
    for (const height of heights) await withOutput({ ...hook(dir, "a"), options: { height }, taken }, write(String(height)));
  };
  await batch(480, 720);
  for (let again = 0; again < 2; again++) {
    await batch(480, 480);
    assert.deepEqual(clips(dir), { "hook.mp4": "480", "hook_2.mp4": "720", "hook_3.mp4": "480" });
  }
});

// Waits out the ten seconds withOutput gives a lock: a crash can hold one for two minutes.
test("a finished clip is kept when the folder's lock can't be had, and replaces nothing", async () => {
  const dir = folder("locked");
  await withOutput(hook(dir, "a"), write("a"));
  await withLock(dir, ".clipsfarm", async () => {
    const [again, other] = await Promise.all([withOutput(hook(dir, "a"), write("a again")), withOutput(hook(dir, "b"), write("b"))]);
    for (const f of [again, other]) assert.match(path.basename(f), /^hook_x[0-9a-f]{12}\.mp4$/);
    assert.equal(readFileSync(again, "utf8") + readFileSync(other, "utf8"), "a againb");
  });
  assert.equal(clips(dir)["hook.mp4"], "a");
  assert.deepEqual(hidden(dir), [RECORD]);
});

test("the post description goes next to the clip, under the name the clip got", { skip }, async () => {
  const dir = folder("description");
  const r = await createClips([job("aaa", 1, 9, { label: "hook", description: "about aaa" }), job("bbb", 1, 9, { label: "hook", description: "about bbb" })], dir);
  assert.deepEqual(names(dir), ["hook.mp4", "hook.txt", "hook_2.mp4", "hook_2.txt"]);
  for (const [i, v] of ["aaa", "bbb"].entries()) {
    assert.equal(r[i].descriptionPath, r[i].path!.replace(/mp4$/, "txt"));
    assert.match(readFileSync(r[i].descriptionPath!, "utf8"), new RegExp(`about ${v}`));
    assert.match(readFileSync(r[i].path!, "utf8"), new RegExp(v));
  }
});

test("the order of a job's fields does not make it another job", { skip }, async () => {
  const dir = folder("order");
  const low = job("aaa", 60, 80, { label: "hook", maxHeight: 480, corrections: [{ from: "a", to: "b" }] });
  const made = await createClips([low, { ...low, maxHeight: 720 }], dir);
  // The version in the second file, written the other way round: it must find that file, not the first one.
  const second = made.find((r) => r.path!.endsWith("hook_2.mp4"))!;
  const turned = Object.fromEntries(Object.entries({ ...second.job, corrections: [{ to: "b", from: "a" }] }).reverse()) as unknown as ClipJob;
  assert.equal((await createClip(turned, dir)).path, second.path);
});

test("a folder reached through a link is the same folder", { skip }, async () => {
  const dir = folder("real");
  const link = folder("link");
  mkdirSync(dir);
  symlinkSync(dir, link);
  const r = await Promise.all([createClip(job("aaa", 60, 80, { label: "hook" }), dir), createClip(job("bbb", 5, 9, { label: "hook" }), link)]);
  assert.deepEqual(names(dir), ["hook.mp4", "hook_2.mp4"]);
  // Each result names the folder as it was asked for, and its file holds that very clip.
  assert.deepEqual(r.map((x) => path.dirname(x.path!)), [dir, link]);
  assert.deepEqual(r.map((x) => readFileSync(x.path!, "utf8")), ["aaa *60-80 1080", "bbb *5-9 1080"]);
});

test("processes that finish different clips with one name at once each get their own file", { skip }, async () => {
  const dir = folder("processes");
  const cli = (v: string) =>
    new Promise<number | null>((r) =>
      spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "clip", job(v, 0, 0).url, "60", "80", "--label", "hook", "--no-preview", "--out", dir], { stdio: "ignore" }).on("close", r),
    );
  // The lock is held until every clip is rendered, so all of them are waiting to be named when it opens.
  let ends: Promise<(number | null)[]> | undefined;
  await withLock(dir, ".clipsfarm", async () => {
    ends = Promise.all(["aaa", "bbb"].map(cli));
    const rendered = () => hidden(dir).filter((f) => f.endsWith(".mp4"));
    for (let i = 0; i < 160 && rendered().length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(rendered().length, 2);
    assert.deepEqual(names(dir), [], "no clip has a name while another process holds the lock");
  });
  assert.deepEqual(await ends, [0, 0]);
  const made = clips(dir);
  delete made["manifest.json"];
  assert.deepEqual(Object.keys(made), ["hook.mp4", "hook_2.mp4"]);
  assert.deepEqual(Object.values(made).sort(), ["aaa *60-80 1080", "bbb *60-80 1080"]);
  assert.deepEqual(hidden(dir), [RECORD]);
});

const T0 = Date.parse("2026-12-06T18:00:00.000Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();

test("viral clips and roundups that share a title keep their own files", { skip: skip || (!hasFfmpeg && "ffmpeg or ffprobe not installed") }, async () => {
  const dir = folder("viral");
  const src = path.join(root, "src.mp4");
  spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10:duration=1", "-c:v", "libx264", "-preset", "ultrafast", src]);
  const cut = async (j: ClipJob) => ({ ok: true, job: j, path: src, durationSec: Number(j.end) - Number(j.start), elapsedMs: 1, sourceStart: Number(j.start), videoTitle: "Same Title", videoId: j.url.slice(-3) });
  // No label: the name is the title and the start, so another end or another video asks for the same one.
  const viral = (v: string, end: number) => createViralClip({ ...job(v, 60, end), style: "viral", captions: false }, dir, { cut });
  const made = await Promise.all([viral("aaa", 80), viral("aaa", 95), viral("bbb", 80)]);
  assert.ok(made.every((r) => r.ok), JSON.stringify(made));
  assert.deepEqual(names(dir), ["same-title-1-00_2_viral.mp4", "same-title-1-00_3_viral.mp4", "same-title-1-00_viral.mp4"]);
  assert.equal((await viral("bbb", 80)).path, made[2].path);

  const roundup = (a: string, corrections?: { from: string; to: string }[]) =>
    createRoundup({ title: "Best of", captions: false, segments: [{ url: `https://x/${a}`, start: 0, end: 1, corrections }, { url: "https://x/bbb", start: 0, end: 1 }] }, dir, { cut });
  const one = await roundup("aaa");
  const two = await roundup("ccc");
  assert.deepEqual([one, two].map((r) => path.basename(r.path!)), ["best-of_roundup.mp4", "best-of_2_roundup.mp4"]);
  assert.equal(two.previewPath, two.path!.replace(/mp4$/, "jpg"));
  // Running it again with a caption fixed is how a roundup is corrected: it replaces the first, also with a link written another way.
  assert.equal((await roundup("short-link/aaa", [{ from: "a", to: "b" }])).path, one.path);
  assert.deepEqual(names(dir).filter((f) => f.endsWith("_roundup.mp4")), ["best-of_2_roundup.mp4", "best-of_roundup.mp4"]);
});

test("a live clip is the moment it shows, not the words it was asked with", { skip: skip || (!hasFfmpeg && "ffmpeg or ffprobe not installed") }, async (t) => {
  const dir = folder("live");
  const seg = path.join(root, "seg.ts");
  spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=2", "-c:v", "libx264", "-preset", "ultrafast", "-f", "mpegts", seg]);
  // The stream's window: 10 segments of 2 s that end `edge` seconds after T0. Clips are copied from the segment they start in.
  let edge = 100;
  t.mock.method(globalThis, "fetch", async (url: string) =>
    new Response(url === "http://fake/list" ? `#EXT-X-PROGRAM-DATE-TIME:${iso(edge - 20)}\n${"#EXTINF:2.0,\nhttp://fake/seg\n".repeat(10)}` : readFileSync(seg)));
  const styles: [string, Partial<ClipJob>][] = [["", {}], ["_vertical", { vertical: true }], ["_viral", { style: "viral", captions: false }]];
  const make = (start: string | number, end: string) =>
    Promise.all(styles.map(async ([, extra]) => {
      const r = await createClip(job("live", start, end, { label: "hook", ...extra }), dir);
      assert.ok(r.ok, JSON.stringify(r));
      return path.basename(r.path!);
    }));
  const files = (n: string) => styles.map(([ending]) => `hook${n}${ending}.mp4`);
  edge = 100;
  assert.deepEqual(await make(-3, "now"), files(""));
  edge = 101;
  assert.deepEqual(await make(-3, "now"), files("_2"), "the same words a moment later are another moment");
  assert.deepEqual(await make(iso(97), iso(100)), files(""), "the first moment, asked for by the clock");
});
