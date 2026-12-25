/**
 * `clipsfarm live` against a fake stream, run as its own process by test/live-exit.test.ts. The clock runs 300 times
 * faster than real time, so the 5 minute wait for cuts takes a second. argv: scenario, output folder. In the "lookup"
 * scenarios the real lookup runs, with the yt-dlp test/live-exit.test.ts puts on PATH.
 */
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { exec, type HlsSegment, type RawInfo } from "../../src/core.js";
import { liveCommand, realDeps } from "../../src/live.js";
import { runClaude } from "../../src/pick.js";

const [scenario, dir] = process.argv.slice(2);
const SPEED = scenario === "lookup" ? 1 : 300;
if (scenario === "windows") Object.defineProperty(process, "platform", { value: "win32" });
const T0 = Date.now();
let now = T0;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const info = {
  id: "abc",
  title: scenario === "flush" ? "long title ".repeat(40_000) : "Test Stream",
  duration: null,
  is_live: true,
  formats: [{ format_id: "1", url: "http://fake/a.m3u8", protocol: "m3u8_native", vcodec: "none", acodec: null, tbr: 50 }],
} as unknown as RawInfo;
let said = false;

Object.assign(realDeps, {
  getInfo: scenario.startsWith("lookup") ? realDeps.getInfo : async () => info,
  peekInfo: async () => info,
  adoptInfo: () => {},
  fetchPlaylist: async (): Promise<HlsSegment[]> => {
    const last = Math.floor((now - T0) / 5000);
    return Array.from({ length: 30 }, (_, i) => ({ seq: last + i, start: i * 5, dur: 5, url: `s${last + i}`, pdt: T0 + (last + i - 30) * 5000 }));
  },
  transcribe: async () => (said ? [] : ((said = true), [{ start: 5, end: 5.5, text: "zebra" }])),
  cutClip: async (job: never) => {
    const file = path.join(dir, "clip.mp4");
    writeFileSync(path.join(dir, "cutting"), "");
    if (scenario === "stuck") await new Promise(() => {});
    if (scenario === "warn") {
      await wait(1000);
      for (const s of [console.log, console.error]) s("a warning");
      await wait(200);
      console.error("another");
    }
    if (scenario === "fails") return { ok: false, job, error: "no luck", elapsedMs: 1 };
    // Programs that end only when they are killed: one that clipsfarm started and one which that one started.
    if (scenario === "stubborn" || scenario === "windows") await exec("sh", [path.join(dir, "bin", "yt-dlp"), "both"]);
    if (scenario === "claude") await runClaude("which moments?", 60_000);
    // A program that is over at once and leaves one that it started running.
    if (scenario === "leftover") {
      await exec("sh", ["-c", `sh '${path.join(dir, "bin", "yt-dlp")}' child > /dev/null 2>&1 &`]);
      while (!existsSync(path.join(dir, "bin", "pids"))) await wait(20);
    }
    // A stand-in for ffmpeg: a child process that needs a while and writes the clip at the end.
    if (scenario !== "flush") await exec("sh", ["-c", `sleep ${scenario === "leftover" ? 1.5 : 3}; echo clip > '${file}'`]);
    return { ok: true, job, path: file, elapsedMs: 1 };
  },
  record: async () => {
    await wait(300);
    writeFileSync(path.join(dir, "recorded"), existsSync(path.join(dir, "clip.mp4")) ? "with clip" : "");
  },
  now: () => now,
  sleep: async (ms: number, signal?: AbortSignal) => {
    const until = Date.now() + ms / SPEED;
    while (Date.now() < until && !signal?.aborted) await wait(Math.min(20, Math.max(1, until - Date.now())));
    if (!signal?.aborted) now += ms;
  },
  whisperReady: () => true,
});
// Something left open (a hung download, say) must not keep the finished command alive.
setInterval(() => {}, 1000);
await liveCommand(["https://www.youtube.com/watch?v=abc"], { when: "zebra", "max-clips": "1", before: "2", after: "2" }, dir);
