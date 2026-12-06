#!/usr/bin/env node
// Times the whole path a watch takes for one video: metadata, transcript, picking, rendering.
// The numbers in docs/BENCHMARK.md come from this file.
//
//   npm run build
//   node examples/benchmark.mjs <youtube-url> [--picker transcript|auto] [--clips 3] [--seconds 30] [--layout stack] [--out dir]
//
// "transcript" picks with the free heuristic: no AI and no comment or chat requests.
// "auto" is what a watch does by default: audience signals, then the local Claude Code CLI when it is installed.
// Renders go to --out (default: a new folder in the temp directory). Delete them when you are done.
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const url = args.find((a) => /^https?:\/\//.test(a));
if (!url) {
  console.error("usage: node examples/benchmark.mjs <youtube-url> [--picker transcript|auto] [--clips 3] [--seconds 30] [--layout stack] [--out dir]");
  process.exit(1);
}
const picker = flag("picker", "transcript");
const clipsPerVideo = Number(flag("clips", "3"));
const clipSeconds = Number(flag("seconds", "30"));
// "stack" adds the close-up of the speaker under the whole frame (face finding on every clip).
const layout = flag("layout", undefined);
const outDir = path.resolve(flag("out", mkdtempSync(path.join(os.tmpdir(), "clipsfarm-bench-"))));
// Its own data folder, so the run never reads or writes your taste or watch state.
process.env.CLIPSFARM_HOME ??= mkdtempSync(path.join(os.tmpdir(), "clipsfarm-bench-home-"));

const dist = new URL("../dist/", import.meta.url);
const { createClips, getRawInfo, getTranscript, limiter } = await import(new URL("core.js", dist));
const { transcribeUrl } = await import(new URL("viral.js", dist));
const { chooseMoments, wordsToSegments, hookFromTitle } = await import(new URL("watch.js", dist));
const { getAudienceSignals } = await import(new URL("signals.js", dist));

const stages = [];
const timed = async (name, fn) => {
  const t0 = performance.now();
  const value = await fn();
  stages.push([name, (performance.now() - t0) / 1000]);
  return value;
};

const t0 = performance.now();
const info = await timed("metadata", () => getRawInfo(url));

let transcriptFrom = "YouTube captions";
let segs = await timed("captions request", () => getTranscript(url, "en").catch(() => []));
if (!segs.length) {
  transcriptFrom = "whisper.cpp on this machine";
  const words = await timed("transcribe the whole video (whisper)", () => limiter.run(() => transcribeUrl(url)));
  segs = words?.length ? wordsToSegments(words) : [];
}

const cheap = picker === "transcript" || picker === "heatmap";
const audience = cheap ? undefined : await timed("audience signals", () => getAudienceSignals(url).catch(() => undefined));
const watch = { id: "bench", query: "", everyMinutes: 60, picker, clipsPerVideo, clipSeconds };
const { moments, method, warnings, skipped } = await timed("pick moments", () => chooseMoments(watch, info, segs, audience));
const machine = () => {
  const cpu = os.cpus();
  return `${cpu[0]?.model ?? "unknown"}, ${cpu.length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB, ${os.platform()} ${os.release()}, Node ${process.version}`;
};
const report = () => {
  console.log(`\nVideo: ${info.duration} s`);
  console.log(`Machine: ${machine()}`);
  console.log(`Transcript: ${transcriptFrom}. Picked by: ${method}.`);
  for (const [name, sec] of stages) console.log(`  ${sec.toFixed(1).padStart(6)} s  ${name}`);
  console.log(`  ${((performance.now() - t0) / 1000).toFixed(1).padStart(6)} s  total`);
};
if (!moments.length) {
  // The AI picker may decide nothing in a video is worth posting. That is a result, not an error: the times still count.
  report();
  console.log(`No clips: ${skipped ?? "no moment could be picked"}. ${warnings.join(" ")}`);
  process.exit(2);
}

const jobs = moments.map((m, i) => ({
  url,
  start: Number(m.start.toFixed(2)),
  end: Number(m.end.toFixed(2)),
  style: "viral",
  title: m.hook ?? hookFromTitle(info.title),
  corrections: m.fixes,
  layout,
  label: `bench-${i + 1}`,
}));
const results = await timed(`render ${jobs.length} vertical clips with captions${layout === "stack" ? " (stack layout)" : ""}`, () => createClips(jobs, outDir));
report();
const ok = results.filter((r) => r.ok);
console.log(`Clips: ${ok.length} of ${results.length} rendered, ${ok.map((r) => `${Math.round(r.durationSec ?? 0)} s`).join(", ")}. In ${outDir}`);
for (const r of results) if (!r.ok) console.log(`  failed: ${r.error}`);
if (warnings.length) console.log(`Notes: ${warnings.join(" ")}`);
process.exit(ok.length === results.length ? 0 : 1);
