// Offline tests for src/tools.ts: nothing here may touch the network. Every download goes through a fake fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  compareVersions,
  createTools,
  ffmpegPinFor,
  FFMPEG_PINS,
  installVerified,
  isYtdlpBreakage,
  parseChecksums,
  parseFfmpegInfo,
  replaceFile,
  updateCheckDue,
  ytdlpAsset,
  type FetchFn,
  type ToolDeps,
} from "../src/tools.js";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "clipsfarm-tools-"));
const read = (f: string) => readFileSync(f, "utf8").trim();

// ---------- pure helpers ----------

test("compareVersions compares numbers, not strings, and ranks nightly builds above their stable", () => {
  assert.ok(compareVersions("2026.08.19", "2026.12.06") < 0);
  assert.ok(compareVersions("2026.12.06", "2026.08.19") > 0);
  assert.equal(compareVersions("2026.12.06", "2026.12.6"), 0);
  assert.ok(compareVersions("2026.9.1", "2026.10.1") < 0); // string compare would say the opposite
  assert.ok(compareVersions("2026.12.06.003813", "2026.12.06") > 0);
  assert.ok(compareVersions("2026.12.06.003813", "2026.12.07") < 0);
  assert.equal(compareVersions("2026.12.06", "2026.12.06"), 0);
});

test("ytdlpAsset picks the right standalone asset per platform", () => {
  const a = (platform: NodeJS.Platform, arch: string, musl = false) => ytdlpAsset({ platform, arch, musl });
  assert.equal(a("darwin", "arm64"), "yt-dlp_macos");
  assert.equal(a("darwin", "x64"), "yt-dlp_macos");
  assert.equal(a("linux", "x64"), "yt-dlp_linux");
  assert.equal(a("linux", "arm64"), "yt-dlp_linux_aarch64");
  assert.equal(a("linux", "x64", true), "yt-dlp_musllinux");
  assert.equal(a("linux", "arm64", true), "yt-dlp_musllinux_aarch64");
  assert.equal(a("win32", "x64"), "yt-dlp.exe");
  assert.equal(a("win32", "ia32"), "yt-dlp_x86.exe");
  assert.equal(a("win32", "arm64"), "yt-dlp_arm64.exe");
  // No raw standalone binary is published for these: a clear "install it yourself" error.
  assert.throws(() => a("linux", "arm"), /no standalone binary for linux\/arm.*Install it yourself/);
  assert.throws(() => a("freebsd", "x64"), /Install it yourself/);
});

test("ffmpegPinFor covers the five pinned platforms and nothing else", () => {
  for (const [platform, arch] of [["darwin", "arm64"], ["darwin", "x64"], ["linux", "x64"], ["linux", "arm64"], ["win32", "x64"]] as const) {
    const pin = ffmpegPinFor({ platform, arch });
    assert.ok(pin, `${platform}-${arch}`);
    assert.match(pin.sha256, /^[0-9a-f]{64}$/);
    assert.match(pin.url, new RegExp(`/ffmpeg-static/releases/download/b[0-9.]+/ffmpeg-${platform}-${arch}\\.gz$`));
  }
  assert.equal(Object.keys(FFMPEG_PINS).length, 5);
  assert.equal(ffmpegPinFor({ platform: "linux", arch: "arm" }), undefined);
  assert.equal(ffmpegPinFor({ platform: "win32", arch: "arm64" }), undefined);
});

test("parseChecksums reads SHA2-256SUMS lines", () => {
  const h1 = "a".repeat(64);
  const h2 = "B".repeat(64);
  const m = parseChecksums(`${h1}  yt-dlp_linux\n${h2} *yt-dlp.exe\nnot a checksum line\n\n`);
  assert.equal(m.get("yt-dlp_linux"), h1);
  assert.equal(m.get("yt-dlp.exe"), "b".repeat(64));
  assert.equal(m.size, 2);
});

test("isYtdlpBreakage: YouTube breakage yes, 429 rate limiting and ordinary errors no", () => {
  for (const t of [
    "ERROR: unable to download video data: HTTP Error 403: Forbidden",
    "WARNING: [youtube] nsig extraction failed: Some formats may be missing",
    "ERROR: [youtube] abc: Sign in to confirm you’re not a bot",
    "ERROR: ffmpeg exited with code 1",
    "ERROR: [youtube] abc: Unable to extract initial player response; please report this issue",
    "ERROR: [youtube] abc: Requested format is not available. Use --list-formats",
    "ERROR: [youtube] abc: Signature extraction failed",
    "ERROR: [youtube] abc: Failed to extract any player response",
    "HTTP Error 400: Precondition check failed",
  ])
    assert.equal(isYtdlpBreakage(t), true, t);
  for (const t of [
    "ERROR: unable to download video data: HTTP Error 429: Too Many Requests",
    "yt-dlp exited 1: HTTP Error 429: Too Many Requests",
    "ERROR: [youtube] abc: Video unavailable",
    "ERROR: [youtube] abc: Private video. Sign in if you've been granted access",
    "Failed to run yt-dlp: spawn ENOENT",
    "https://example.com/watch?v=abc14034x", // 403 inside an id is not an HTTP status
  ])
    assert.equal(isYtdlpBreakage(t), false, t);
  // The full stderr counts, not just the last lines kept in the message.
  assert.equal(isYtdlpBreakage(Object.assign(new Error("yt-dlp exited 1: boom"), { stderr: "nsig extraction failed\nboom" })), true);
});

test("updateCheckDue allows one check per hour", () => {
  const hour = 3600_000;
  assert.equal(updateCheckDue(undefined, 5 * hour), true);
  assert.equal(updateCheckDue(NaN, 5 * hour), true);
  assert.equal(updateCheckDue(5 * hour - 10 * 60_000, 5 * hour), false);
  assert.equal(updateCheckDue(5 * hour - hour, 5 * hour), true);
  assert.equal(updateCheckDue(6 * hour, 5 * hour), true); // a stamp from the future (clock moved) doesn't block forever
});

// ---------- ffmpeg -i parser (real captured output) ----------

const FIX = path.join(import.meta.dirname, "fixtures", "ffmpeg-i");
for (const build of ["homebrew-8.0.1", "managed-6.0"]) {
  test(`parseFfmpegInfo reads real ffmpeg ${build} output`, () => {
    // plain.mp4: 640x360 h264 + aac, 2.5s
    assert.deepEqual(parseFfmpegInfo(readFileSync(path.join(FIX, `${build}-plain.txt`), "utf8")), { width: 640, height: 360, duration: 2.5, hasAudio: true });
    // sar.mp4: 320x240, SAR 4:3, no audio. Like ffprobe, the coded size is reported: the SAR is not applied.
    assert.deepEqual(parseFfmpegInfo(readFileSync(path.join(FIX, `${build}-sar.txt`), "utf8")), { width: 320, height: 240, duration: 1.5, hasAudio: false });
    // rot.mp4: displaymatrix rotation of 90 degrees. ffprobe also reports the unrotated 640x360.
    assert.deepEqual(parseFfmpegInfo(readFileSync(path.join(FIX, `${build}-rot.txt`), "utf8")), { width: 640, height: 360, duration: 2.5, hasAudio: true });
  });
}

test("parseFfmpegInfo handles hours, ignores the 0x codec tag, and rejects files without video", () => {
  const out = "  Duration: 01:02:03.50, start: 0.0\n  Stream #0:0: Video: h264 (avc1 / 0x31637661), yuv420p, 1920x1080 [SAR 1:1 DAR 16:9], 30 fps\n  Stream #0:1: Audio: aac";
  assert.deepEqual(parseFfmpegInfo(out), { width: 1920, height: 1080, duration: 3723.5, hasAudio: true });
  assert.throws(() => parseFfmpegInfo("  Duration: 00:00:05.00\n  Stream #0:0: Audio: aac"), /no video stream/);
  assert.throws(() => parseFfmpegInfo("garbage"), /no video stream/);
});

// ---------- downloads ----------

const respond = (body: Buffer | string | null, init?: ResponseInit) => new Response(body as BodyInit | null, init);

test("installVerified installs a file whose hash matches and leaves no temp files", async () => {
  const dir = tmp();
  const body = Buffer.from("hello binary");
  const dest = path.join(dir, "bin", "tool");
  await installVerified({ fetchFn: async () => respond(body), url: "https://x/tool", sha256: sha(body), dest, platform: "linux", onStart: () => {} });
  assert.equal(read(dest), "hello binary");
  assert.deepEqual(readdirSync(path.dirname(dest)), ["tool"]);
  rmSync(dir, { recursive: true });
});

test("installVerified rejects a checksum mismatch, never runs the file and keeps the old copy", async () => {
  const dir = tmp();
  const dest = path.join(dir, "tool");
  writeFileSync(dest, "old");
  let smoked = false;
  await assert.rejects(
    installVerified({
      fetchFn: async () => respond("tampered"),
      url: "https://x/tool",
      sha256: sha("genuine"),
      dest,
      platform: "linux",
      onStart: () => {},
      smoke: async () => void (smoked = true),
    }),
    /Checksum mismatch/,
  );
  assert.equal(smoked, false);
  assert.equal(read(dest), "old");
  assert.deepEqual(readdirSync(dir), ["tool"]);
  rmSync(dir, { recursive: true });
});

test("installVerified gunzips, rejects an HTTP error and keeps the old copy when the smoke test fails", async () => {
  const dir = tmp();
  const dest = path.join(dir, "ffmpeg");
  const gz = gzipSync("unpacked");
  await installVerified({ fetchFn: async () => respond(gz), url: "https://x/f.gz", sha256: sha(gz), dest, gunzip: true, platform: "linux", onStart: () => {} });
  assert.equal(read(dest), "unpacked");
  await assert.rejects(installVerified({ fetchFn: async () => respond("nope", { status: 404 }), url: "https://x/f.gz", sha256: sha(gz), dest, platform: "linux", onStart: () => {} }), /HTTP 404/);
  await assert.rejects(
    installVerified({ fetchFn: async () => respond(gz), url: "https://x/f.gz", sha256: sha(gz), dest, gunzip: true, platform: "linux", onStart: () => {}, smoke: async () => { throw new Error("does not run"); } }),
    /does not run/,
  );
  assert.equal(read(dest), "unpacked");
  assert.deepEqual(readdirSync(dir), ["ffmpeg"]);
  rmSync(dir, { recursive: true });
});

test("two racing installs both finish and leave one complete file", async () => {
  const dir = tmp();
  const body = Buffer.alloc(300_000, 7);
  const dest = path.join(dir, "tool");
  const one = () => installVerified({ fetchFn: async () => respond(body), url: "https://x/t", sha256: sha(body), dest, platform: "linux", onStart: () => {} });
  await Promise.all([one(), one(), one()]);
  assert.equal(sha(readFileSync(dest)), sha(body));
  assert.deepEqual(readdirSync(dir), ["tool"]);
  rmSync(dir, { recursive: true });
});

// ---------- the toolbox with fakes ----------

interface Fixture {
  sys: string;
  bin: string;
  logs: string[];
  fetched: string[];
  deps: Partial<ToolDeps>;
  cleanup: () => void;
}

/** A fake world: GitHub serves `stable`/`nightly` yt-dlp builds whose "binary" is just their version string. */
function world(opts: { sysYtdlp?: string; stable?: string; nightly?: string; env?: NodeJS.ProcessEnv; now?: number; ffmpegBody?: Buffer; badSums?: boolean } = {}): Fixture {
  const root = tmp();
  const sys = path.join(root, "sys");
  const bin = path.join(root, "home", "bin");
  mkdirSync(sys, { recursive: true });
  if (opts.sysYtdlp) writeFileSync(path.join(sys, "yt-dlp"), opts.sysYtdlp);
  const logs: string[] = [];
  const fetched: string[] = [];
  const builds: Record<string, string | undefined> = { "yt-dlp/yt-dlp": opts.stable, "yt-dlp/yt-dlp-nightly-builds": opts.nightly };
  const ffGz = opts.ffmpegBody && gzipSync(opts.ffmpegBody);
  const fetchFn: FetchFn = async (url) => {
    fetched.push(url);
    let m = /github\.com\/(yt-dlp\/[^/]+)\/releases\/latest$/.exec(url);
    if (m) return respond(null, { status: 302, headers: { location: `https://github.com/${m[1]}/releases/tag/${builds[m[1]]}` } });
    m = /github\.com\/(yt-dlp\/[^/]+)\/releases\/download\/([^/]+)\/(.+)$/.exec(url);
    if (m) {
      assert.equal(m[2], builds[m[1]], "downloads are pinned to the tag that was looked up");
      if (m[3] === "SHA2-256SUMS") return respond(`${sha(opts.badSums ? "other" : m[2])}  yt-dlp_linux\n${sha("x")}  yt-dlp_macos\n`);
      if (m[3] === "yt-dlp_linux") return respond(m[2]);
    }
    if (ffGz && /ffmpeg-static\/releases\/download\/.*ffmpeg-linux-x64\.gz$/.test(url)) return respond(ffGz);
    return respond("not found", { status: 404 });
  };
  const deps: Partial<ToolDeps> = {
    binDir: bin,
    env: { PATH: sys, ...opts.env },
    platform: "linux",
    arch: "x64",
    musl: false,
    fetch: fetchFn,
    now: () => opts.now ?? 1_000_000_000_000,
    log: (m) => logs.push(m),
    run: async (file, args) => {
      const c = read(file);
      return args[0] === "-version" ? `ffmpeg version ${c} Copyright (c) the FFmpeg developers` : c;
    },
    ffmpegPins: ffGz ? { "linux-x64": { bytes: ffGz.length, sha256: sha(ffGz) } } : {},
  };
  return { sys, bin, logs, fetched, deps, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const put = (dir: string, name: string, content: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), content);
  return path.join(dir, name);
};

test("resolve order: an explicit path always wins", async () => {
  const w = world({ sysYtdlp: "2026.08.19" });
  put(w.bin, "yt-dlp", "2026.12.06");
  const t = createTools({ ...w.deps, env: { PATH: w.sys, CLIPSFARM_YTDLP: "/custom/yt-dlp", CLIPSWARM_FFMPEG: "/legacy/ffmpeg" } });
  assert.equal(await t.resolveTool("yt-dlp"), "/custom/yt-dlp");
  assert.equal(await t.resolveTool("ffmpeg"), "/legacy/ffmpeg"); // legacy CLIPSWARM_ spelling accepted
  assert.deepEqual(w.fetched, []);
  w.cleanup();
});

test("resolve order: yt-dlp uses the newer of the managed and PATH copies", async () => {
  const newerManaged = world({ sysYtdlp: "2026.08.19" });
  put(newerManaged.bin, "yt-dlp", "2026.12.06");
  assert.equal(await createTools(newerManaged.deps).resolveTool("yt-dlp"), path.join(newerManaged.bin, "yt-dlp"));

  const newerSystem = world({ sysYtdlp: "2026.12.06" });
  put(newerSystem.bin, "yt-dlp", "2026.08.19");
  assert.equal(await createTools(newerSystem.deps).resolveTool("yt-dlp"), path.join(newerSystem.sys, "yt-dlp"));

  const tie = world({ sysYtdlp: "2026.12.06" });
  put(tie.bin, "yt-dlp", "2026.12.06");
  assert.equal(await createTools(tie.deps).resolveTool("yt-dlp"), path.join(tie.sys, "yt-dlp"));

  const nightly = world({ sysYtdlp: "2026.12.06" });
  put(nightly.bin, "yt-dlp", "2026.12.06.003813");
  assert.equal(await createTools(nightly.deps).resolveTool("yt-dlp"), path.join(nightly.bin, "yt-dlp"));
  for (const w of [newerManaged, newerSystem, tie, nightly]) assert.deepEqual(w.fetched, []);
  for (const w of [newerManaged, newerSystem, tie, nightly]) w.cleanup();
});

test("resolve order: ffmpeg prefers PATH, then the managed copy; ffprobe is never downloaded", async () => {
  const both = world();
  put(both.sys, "ffmpeg", "8.0");
  put(both.bin, "ffmpeg", "6.0");
  const t = createTools(both.deps);
  assert.equal(await t.resolveTool("ffmpeg"), path.join(both.sys, "ffmpeg"));
  assert.equal(t.hasTool("ffprobe"), false);
  await assert.rejects(t.resolveTool("ffprobe"), /ffprobe was not found/);

  const onlyManaged = world();
  put(onlyManaged.bin, "ffmpeg", "6.0");
  const t2 = createTools(onlyManaged.deps);
  assert.equal(await t2.resolveTool("ffmpeg"), path.join(onlyManaged.bin, "ffmpeg"));
  assert.equal(t2.hasTool("ffmpeg"), true); // a managed copy counts as present
  assert.deepEqual([...both.fetched, ...onlyManaged.fetched], []);
  both.cleanup();
  onlyManaged.cleanup();
});

test("with CLIPSFARM_NO_AUTO_INSTALL nothing is downloaded and the error names the tool and the manual install", async () => {
  const w = world({ env: { CLIPSFARM_NO_AUTO_INSTALL: "1" } });
  const t = createTools({ ...w.deps, env: { PATH: w.sys, CLIPSFARM_NO_AUTO_INSTALL: "1" } });
  await assert.rejects(t.resolveTool("yt-dlp"), /yt-dlp was not found.*CLIPSFARM_NO_AUTO_INSTALL.*brew install yt-dlp/s);
  await assert.rejects(t.resolveTool("ffmpeg"), /ffmpeg was not found.*brew install ffmpeg/s);
  const win = createTools({ ...w.deps, platform: "win32", env: { PATH: w.sys, CLIPSFARM_NO_AUTO_INSTALL: "1" } });
  await assert.rejects(win.resolveTool("yt-dlp"), /winget install yt-dlp\.yt-dlp/);
  assert.deepEqual(w.fetched, []);
  w.cleanup();
});

test("first use downloads yt-dlp (verified, announced on both ends) and the second use downloads nothing", async () => {
  const w = world({ stable: "2026.12.06" });
  const t = createTools(w.deps);
  const exe = await t.resolveTool("yt-dlp");
  assert.equal(exe, path.join(w.bin, "yt-dlp"));
  assert.equal(read(exe), "2026.12.06");
  assert.equal(w.logs.length, 2);
  assert.match(w.logs[0], /downloading yt-dlp 2026\.12\.06 .*to .*yt-dlp/);
  assert.match(w.logs[1], /installed yt-dlp 2026\.12\.06/);
  const calls = w.fetched.length;
  assert.equal(await t.resolveTool("yt-dlp"), exe);
  assert.equal(await createTools(w.deps).resolveTool("yt-dlp"), exe);
  assert.equal(w.fetched.length, calls);
  assert.deepEqual(readdirSync(w.bin), ["yt-dlp"]);
  w.cleanup();
});

test("CLIPSFARM_YTDLP_CHANNEL=nightly makes the first download a nightly build", async () => {
  const w = world({ stable: "2026.12.06", nightly: "2026.12.06.003813", env: { CLIPSFARM_YTDLP_CHANNEL: "nightly" } });
  const t = createTools({ ...w.deps, env: { PATH: w.sys, CLIPSFARM_YTDLP_CHANNEL: "nightly" } });
  assert.equal(read(await t.resolveTool("yt-dlp")), "2026.12.06.003813");
  assert.ok(w.fetched.every((u) => u.includes("nightly-builds")));
  w.cleanup();
});

test("a yt-dlp download whose checksum does not match is rejected and nothing is left behind", async () => {
  const w = world({ stable: "2026.12.06", badSums: true });
  const t = createTools(w.deps);
  await assert.rejects(t.resolveTool("yt-dlp"), /Checksum mismatch/);
  assert.equal(existsSync(path.join(w.bin, "yt-dlp")), false);
  assert.deepEqual(readdirSync(w.bin), []);
  w.cleanup();
});

test("first use downloads ffmpeg only when none is installed, verifying the pinned hash", async () => {
  const w = world({ ffmpegBody: Buffer.from("6.0-static") });
  const t = createTools(w.deps);
  const exe = await t.resolveTool("ffmpeg");
  assert.equal(exe, path.join(w.bin, "ffmpeg"));
  assert.equal(read(exe), "6.0-static");
  assert.match(w.logs[0], /downloading ffmpeg .*to .*ffmpeg/);
  assert.match(w.logs[1], /installed ffmpeg/);
  // A tampered asset is refused.
  const bad = world({ ffmpegBody: Buffer.from("real") });
  const pins = bad.deps.ffmpegPins!;
  const evil = createTools({ ...bad.deps, ffmpegPins: { "linux-x64": { ...pins["linux-x64"], sha256: sha("something else") } } });
  await assert.rejects(evil.resolveTool("ffmpeg"), /Checksum mismatch/);
  // Platforms with no pinned build get a clear error naming the manual install.
  const odd = createTools({ ...w.deps, binDir: path.join(w.bin, "x"), arch: "arm" });
  await assert.rejects(odd.resolveTool("ffmpeg"), /no ffmpeg build for linux\/arm.*apt install ffmpeg/s);
  w.cleanup();
  bad.cleanup();
});

// ---------- self-heal ----------

/** A fake yt-dlp call: it fails with `signature` unless the resolved binary is at least `fixedIn`. */
function fakeCall(t: ReturnType<typeof createTools>, fixedIn: string, signature = "ERROR: [youtube] abc: nsig extraction failed: Some formats may be missing") {
  const calls: string[] = [];
  const run = async () => {
    const exe = await t.resolveTool("yt-dlp");
    const version = read(exe);
    calls.push(version);
    if (compareVersions(version, fixedIn) < 0) throw Object.assign(new Error(`yt-dlp exited 1: ${signature}`), { stderr: signature });
    return `ok from ${version}`;
  };
  return { run, calls };
}

test("self-heal: an old yt-dlp fails with nsig, the newer stable is installed, and the retry succeeds", async () => {
  const w = world({ sysYtdlp: "2026.08.19", stable: "2026.12.06", nightly: "2026.12.06.003813" });
  const t = createTools(w.deps);
  const { run, calls } = fakeCall(t, "2026.12.06");
  let changed = 0;
  assert.equal(await t.healYtdlp(run, () => changed++), "ok from 2026.12.06");
  assert.deepEqual(calls, ["2026.08.19", "2026.12.06"]);
  assert.equal(changed, 1);
  assert.equal(read(path.join(w.bin, "yt-dlp")), "2026.12.06");
  assert.ok(!w.fetched.some((u) => u.includes("nightly")), "nightly is only tried when stable did not help");
  assert.match(w.logs.join("\n"), /downloading yt-dlp 2026\.12\.06/);
  assert.equal(read(path.join(w.bin, "update-check")), String(1_000_000_000_000));
  // Later calls keep using the managed copy and don't hit the network again.
  const before = w.fetched.length;
  assert.equal(await t.healYtdlp(run), "ok from 2026.12.06");
  assert.equal(w.fetched.length, before);
  w.cleanup();
});

test("self-heal: parallel failures share one update check", async () => {
  const w = world({ sysYtdlp: "2026.08.19", stable: "2026.12.06" });
  const t = createTools(w.deps);
  const { run } = fakeCall(t, "2026.12.06");
  const out = await Promise.all([1, 2, 3, 4].map(() => t.healYtdlp(run)));
  assert.deepEqual(out, Array(4).fill("ok from 2026.12.06"));
  assert.equal(w.fetched.filter((u) => u.endsWith("/releases/latest")).length, 1);
  assert.equal(w.fetched.filter((u) => u.endsWith("yt-dlp_linux")).length, 1);
  w.cleanup();
});

test("self-heal: stable not newer -> the nightly build is tried once, and it can fix the call", async () => {
  const w = world({ sysYtdlp: "2026.12.06", stable: "2026.12.06", nightly: "2026.12.06.003813" });
  const t = createTools(w.deps);
  const { run, calls } = fakeCall(t, "2026.12.06.003813");
  assert.equal(await t.healYtdlp(run), "ok from 2026.12.06.003813");
  assert.deepEqual(calls, ["2026.12.06", "2026.12.06.003813"]);
  assert.ok(w.fetched.some((u) => u.includes("yt-dlp-nightly-builds")));
  w.cleanup();
});

test("self-heal: already the newest everywhere -> the ORIGINAL error with an accurate hint, no retry", async () => {
  const w = world({ sysYtdlp: "2026.12.06.003813", stable: "2026.12.06", nightly: "2026.12.06.003813" });
  const t = createTools(w.deps);
  const { run, calls } = fakeCall(t, "9999.01.01", "ERROR: [youtube] abc: Sign in to confirm you’re not a bot");
  await assert.rejects(t.healYtdlp(run), (e: Error) => {
    assert.match(e.message, /Sign in to confirm/);
    assert.match(e.message, /yt-dlp 2026\.12\.06\.003813 is already the newest available/);
    assert.match(e.message, /blocking or rate limiting this network/);
    assert.doesNotMatch(e.message, /brew upgrade|yt-dlp -U/);
    return true;
  });
  assert.deepEqual(calls, ["2026.12.06.003813"]);
  assert.equal(existsSync(path.join(w.bin, "yt-dlp")), false, "nothing was installed");
  w.cleanup();
});

test("self-heal: an update that still fails keeps the original error and says what was tried", async () => {
  const w = world({ sysYtdlp: "2026.08.19", stable: "2026.12.06", nightly: "2026.12.06.003813" });
  const t = createTools(w.deps);
  const { run, calls } = fakeCall(t, "9999.01.01");
  await assert.rejects(t.healYtdlp(run), (e: Error) => {
    assert.match(e.message, /nsig extraction failed/);
    assert.match(e.message, /updated yt-dlp 2026\.08\.19 → 2026\.12\.06\.003813 and retried/);
    assert.match(e.message, /already the newest available/);
    return true;
  });
  assert.deepEqual(calls, ["2026.08.19", "2026.12.06", "2026.12.06.003813"]);
  w.cleanup();
});

test("self-heal: 429 rate limiting is not a breakage, so nothing is checked or installed", async () => {
  const w = world({ sysYtdlp: "2026.08.19", stable: "2026.12.06" });
  const t = createTools(w.deps);
  const { run, calls } = fakeCall(t, "9999.01.01", "ERROR: unable to download video data: HTTP Error 429: Too Many Requests");
  await assert.rejects(t.healYtdlp(run), (e: Error) => e.message === "yt-dlp exited 1: ERROR: unable to download video data: HTTP Error 429: Too Many Requests");
  assert.deepEqual(calls, ["2026.08.19"]);
  assert.deepEqual(w.fetched, []);
  w.cleanup();
});

test("self-heal: CLIPSFARM_NO_AUTO_INSTALL keeps the manual hint and never downloads", async () => {
  const w = world({ sysYtdlp: "2026.08.19", stable: "2026.12.06" });
  const t = createTools({ ...w.deps, env: { PATH: w.sys, CLIPSFARM_NO_AUTO_INSTALL: "1" } });
  const { run } = fakeCall(t, "2026.12.06");
  await assert.rejects(t.healYtdlp(run), /nsig.*try updating yt-dlp \(`yt-dlp -U`, `brew upgrade yt-dlp`, or `pip install -U yt-dlp`\)/s);
  assert.deepEqual(w.fetched, []);
  w.cleanup();
});

test("self-heal: at most one update check per hour across processes", async () => {
  const w = world({ sysYtdlp: "2026.08.19", stable: "2026.12.06", now: 5_000_000_000 });
  mkdirSync(w.bin, { recursive: true });
  writeFileSync(path.join(w.bin, "update-check"), String(5_000_000_000 - 10 * 60_000)); // another process checked 10 minutes ago
  const t = createTools(w.deps);
  const { run, calls } = fakeCall(t, "2026.12.06");
  await assert.rejects(t.healYtdlp(run), /less than an hour ago/);
  assert.deepEqual(calls, ["2026.08.19"]);
  assert.deepEqual(w.fetched, []);
  // ... but if that other process installed a fix in the meantime, we use it.
  const w2 = world({ sysYtdlp: "2026.08.19", now: 5_000_000_000 });
  mkdirSync(w2.bin, { recursive: true });
  writeFileSync(path.join(w2.bin, "update-check"), String(5_000_000_000 - 60_000));
  const t2 = createTools(w2.deps);
  const f2 = fakeCall(t2, "2026.12.06");
  const first = f2.run;
  const run2 = () =>
    first().catch((e) => {
      put(w2.bin, "yt-dlp", "2026.12.06"); // the other process finishes right after our call failed
      throw e;
    });
  assert.equal(await t2.healYtdlp(run2), "ok from 2026.12.06");
  assert.deepEqual(w2.fetched, []);
  w.cleanup();
  w2.cleanup();
});

test("self-heal: a failed update check (no network) is reported in the hint", async () => {
  const w = world({ sysYtdlp: "2026.08.19" });
  const t = createTools({ ...w.deps, fetch: async () => { throw new Error("getaddrinfo ENOTFOUND github.com"); } });
  const { run } = fakeCall(t, "2026.12.06");
  await assert.rejects(t.healYtdlp(run), /nsig.*could not \(getaddrinfo ENOTFOUND github\.com\)/s);
  w.cleanup();
});

test("setup reports each tool and installs what is missing", async () => {
  const w = world({ stable: "2026.12.06", ffmpegBody: Buffer.from("6.0-static") });
  const t = createTools(w.deps);
  const lines: string[] = [];
  assert.equal(await t.setup((l) => lines.push(l)), true);
  assert.match(lines[0], /^✓ yt-dlp 2026\.12\.06 {2}\(managed: .*yt-dlp\)$/);
  assert.match(lines[1], /^✓ ffmpeg 6\.0-static {2}\(managed: .*ffmpeg\)$/);
  assert.match(lines[2], /^– ffprobe/);
  // A second run downloads nothing.
  const calls = w.fetched.filter((u) => !u.endsWith("/releases/latest")).length;
  const again = createTools(w.deps);
  assert.equal(await again.setup(() => {}), true);
  assert.equal(w.fetched.filter((u) => !u.endsWith("/releases/latest")).length, calls);
  // With downloads off and nothing installed, setup fails and says how to install.
  const off = world({ env: { CLIPSFARM_NO_AUTO_INSTALL: "1" } });
  const out: string[] = [];
  assert.equal(await createTools({ ...off.deps, env: { PATH: off.sys, CLIPSFARM_NO_AUTO_INSTALL: "1" } }).setup((l) => out.push(l)), false);
  assert.match(out[0], /^✗ yt-dlp/);
  assert.match(out[1], /^✗ ffmpeg/);
  w.cleanup();
  off.cleanup();
});

test("setup updates an older managed yt-dlp but leaves a system copy alone", async () => {
  const w = world({ stable: "2026.12.06", sysYtdlp: "2026.01.01" });
  put(w.bin, "yt-dlp", "2026.08.19");
  put(w.sys, "ffmpeg", "8.0");
  const lines: string[] = [];
  assert.equal(await createTools(w.deps).setup((l) => lines.push(l)), true);
  assert.match(lines[0], /updated managed yt-dlp 2026\.08\.19 → 2026\.12\.06/);
  assert.match(lines[1], /^✓ yt-dlp 2026\.12\.06 {2}\(managed:/);
  const sys = world({ stable: "2026.12.06", sysYtdlp: "2026.01.01" });
  put(sys.sys, "ffmpeg", "8.0");
  const l2: string[] = [];
  await createTools(sys.deps).setup((l) => l2.push(l));
  assert.match(l2[0], /^✓ yt-dlp 2026\.01\.01 {2}\(system:/);
  assert.deepEqual(sys.fetched, []);
  w.cleanup();
  sys.cleanup();
});

test("self-heal: an explicit CLIPSFARM_YTDLP is never replaced or updated", async () => {
  const w = world({ stable: "2026.12.06" });
  const mine = put(w.sys, "my-yt-dlp", "2026.08.19");
  const t = createTools({ ...w.deps, env: { PATH: w.sys, CLIPSFARM_YTDLP: mine } });
  let calls = 0;
  const run = async () => {
    calls++;
    throw Object.assign(new Error("yt-dlp exited 1: nsig extraction failed"), { stderr: "nsig extraction failed" });
  };
  await assert.rejects(t.healYtdlp(run), /nsig.*Automatic updates are off because CLIPSFARM_YTDLP points at a specific yt-dlp/s);
  assert.equal(calls, 1);
  assert.deepEqual(w.fetched, []);
  w.cleanup();
});

// ---------- replacing a running executable (Windows) ----------

test("replaceFile on Windows: when the new file cannot be moved in, the old one goes back and the error is raised", async () => {
  const files = new Map([["bin/yt-dlp.exe", "old"], ["bin/part", "new"]]);
  const move = (a: string, b: string) => {
    if (!files.has(a)) throw new Error(`ENOENT ${a}`);
    files.set(b, files.get(a)!);
    files.delete(a);
  };
  let moves = 0;
  const io = {
    platform: "win32" as const,
    exists: (f: string) => files.has(f),
    rm: async (f: string) => void files.delete(f),
    rename: async (a: string, b: string) => {
      moves++;
      if (moves === 1) throw new Error("EPERM: the exe is running"); // the plain rename over it
      if (a === "bin/part") throw new Error("EBUSY: cannot move the new file in");
      move(a, b);
    },
  };
  await assert.rejects(replaceFile("bin/part", "bin/yt-dlp.exe", io), /EBUSY/);
  assert.equal(files.get("bin/yt-dlp.exe"), "old", "the working binary is back at the canonical path");
  assert.deepEqual([...files.keys()].sort(), ["bin/part", "bin/yt-dlp.exe"], "no moved-aside copy left over");
});

test("replaceFile on Windows: the success path moves the running binary aside under a unique name and removes it", async () => {
  const files = new Map([["bin/yt-dlp.exe", "old"], ["bin/part", "new"]]);
  const asides: string[] = [];
  let first = true;
  const io = {
    platform: "win32" as const,
    exists: (f: string) => files.has(f),
    rm: async (f: string) => void files.delete(f),
    rename: async (a: string, b: string) => {
      if (first) {
        first = false;
        throw new Error("EPERM");
      }
      if (b.endsWith(".old")) asides.push(b);
      files.set(b, files.get(a)!);
      files.delete(a);
    },
  };
  await replaceFile("bin/part", "bin/yt-dlp.exe", io);
  assert.equal(files.get("bin/yt-dlp.exe"), "new");
  assert.equal(files.size, 1);
  assert.match(asides[0], /yt-dlp\.exe\.\d+-[0-9a-f]+\.old$/);
});

test("replaceFile off Windows rethrows the rename error untouched", async () => {
  await assert.rejects(replaceFile("a", "b", { platform: "linux", exists: () => true, rename: async () => Promise.reject(new Error("nope")) }), /nope/);
});
