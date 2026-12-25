import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClipJob } from "../src/core.js";

// A fake yt-dlp first on PATH: `-J` describes the video in the URL, a download writes a file that says what was asked for.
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
else if (a.includes("-J")) console.log(JSON.stringify({ id, title: "Same Title", channel: "C", duration: 600 }));
else {
  if (id === "broken") process.exit(1);
  // The same path written by two jobs at once would show up as one job's text.
  setTimeout(() => require("fs").writeFileSync(a[a.indexOf("-o") + 1], id + " " + a[a.indexOf("--download-sections") + 1] + " " + a[a.indexOf("-f") + 1].match(/\\d+/)[0]), 50);
}
`,
);
chmodSync(path.join(bin, "yt-dlp"), 0o755);
process.env.CLIPSFARM_HOME = path.join(root, "home");
process.env.CLIPSFARM_RETRIES = "0";
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const { createClips, createClip, createViralClip } = await import("../src/core.js");
const { createRoundup } = await import("../src/roundup.js");

const skip = process.platform === "win32" && "the fake yt-dlp is a script";
const job = (v: string, start: string | number, end: string | number, extra: Partial<ClipJob> = {}): ClipJob => ({ url: `https://www.youtube.com/watch?v=${v}`, start, end, preview: false, ...extra });
const folder = (name: string) => path.join(root, name);
const clips = (dir: string) => Object.fromEntries(readdirSync(dir).filter((f) => !f.startsWith(".")).sort().map((f) => [f, readFileSync(path.join(dir, f), "utf8")]));
const names = (dir: string) => Object.keys(clips(dir));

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
  const jobs = [job("aaa", 60, 80, { label: "hook", maxHeight: 720 }), job("aaa", 60, 80, { label: "hook", maxHeight: 480 })];
  const first = await createClips(jobs, dir);
  assert.deepEqual(Object.values(clips(dir)).sort(), ["aaa *60-80 480", "aaa *60-80 720"]);
  const again = await createClips([...jobs].reverse(), dir);
  assert.deepEqual(again.map((x) => x.path).reverse(), first.map((x) => x.path));
  assert.equal(names(dir).length, 2);
  // Alone, too: the second version goes back to its own file.
  const alone = await createClip(jobs[1], dir);
  assert.equal(alone.path, first[1].path);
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

test("a clip made before names were remembered is still replaced; a file someone else named is not", { skip }, async () => {
  const dir = folder("older");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "hook.mp4"), "made by an older clipsfarm");
  writeFileSync(path.join(dir, "hook_2.mp4"), "mine");
  assert.equal(path.basename((await createClip(job("aaa", 60, 80, { label: "hook" }), dir)).path!), "hook.mp4");
  assert.equal(path.basename((await createClip(job("bbb", 60, 80, { label: "hook" }), dir)).path!), "hook_3.mp4");
  assert.equal(clips(dir)["hook_2.mp4"], "mine");
});

test("a failed or deleted clip gives its name back", { skip }, async () => {
  const dir = folder("failed");
  assert.equal((await createClip(job("broken", 60, 80, { label: "hook" }), dir)).ok, false);
  const a = await createClip(job("aaa", 60, 80, { label: "hook" }), dir);
  assert.equal(path.basename(a.path!), "hook.mp4");
  rmSync(a.path!);
  assert.equal((await createClip(job("bbb", 60, 80, { label: "hook" }), dir)).path, a.path);
  // Left by a run that was killed: its process id may be this one's by now (the first program in a container always has the same).
  writeFileSync(path.join(dir, ".clipsfarm.json"), JSON.stringify({ "cut.mp4": { clip: "x", job: "x", pid: process.pid } }));
  assert.equal(path.basename((await createClip(job("aaa", 60, 80, { label: "cut" }), dir)).path!), "cut.mp4");
  assert.ok(!existsSync(path.join(dir, "hook_2.mp4")));
});

test("two clipsfarm processes at once do not write one file", { skip }, async () => {
  const dir = folder("processes");
  const cli = (v: string) =>
    new Promise<number | null>((r) =>
      spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "clip", job(v, 0, 0).url, "60", "80", "--label", "hook", "--no-preview", "--out", dir], { stdio: "ignore" }).on("close", r),
    );
  assert.deepEqual(await Promise.all(["aaa", "bbb", "ccc"].map(cli)), [0, 0, 0]);
  const made = clips(dir);
  delete made["manifest.json"];
  assert.deepEqual(Object.keys(made), ["hook.mp4", "hook_2.mp4", "hook_3.mp4"]);
  assert.deepEqual(Object.values(made).sort(), ["aaa *60-80 1080", "bbb *60-80 1080", "ccc *60-80 1080"]);
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

test("viral clips and roundups that share a title keep their own files", { skip: skip || (!hasFfmpeg && "ffmpeg or ffprobe not installed") }, async () => {
  const dir = folder("viral");
  const src = path.join(root, "src.mp4");
  spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10:duration=1", "-c:v", "libx264", "-preset", "ultrafast", src]);
  const cut = async (j: ClipJob) => ({ ok: true, job: j, path: src, durationSec: 1, elapsedMs: 1, sourceStart: 60, videoTitle: "Same Title", videoId: j.url.slice(-3) });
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
  // Running it again with a caption fixed is how a roundup is corrected: it replaces the first.
  assert.equal((await roundup("aaa", [{ from: "a", to: "b" }])).path, one.path);
});
