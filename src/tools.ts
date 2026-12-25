/**
 * Managed copies of the external tools clipsfarm needs.
 *
 * `npx -y clipsfarm` should work on a machine that has only Node. So clipsfarm
 * keeps its own yt-dlp (and, when none is installed, its own ffmpeg) in
 * `<data dir>/bin/`, verifies every download against a SHA-256 before it is ever
 * run, keeps yt-dlp fresh, and heals itself when YouTube breaks an old yt-dlp.
 *
 * Everything here talks to the outside world through injectable dependencies
 * (`fetch`, a process runner, the clock, the platform), so the tests never touch
 * the network. Progress messages go to stderr: in MCP mode stdout is JSON-RPC.
 *
 * This file must not import core.ts (core.ts imports this one).
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { startProgram } from "./children.js";
import { configEnv, HOME } from "./env.js";

/** The slice of `fetch` this file needs, so tests can inject a fake. */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type ToolName = "yt-dlp" | "ffmpeg" | "ffprobe";
export const TOOL_NAMES: readonly ToolName[] = ["yt-dlp", "ffmpeg", "ffprobe"];
export const isToolName = (s: string): s is ToolName => (TOOL_NAMES as readonly string[]).includes(s);

const ENV_OVERRIDE: Record<ToolName, string> = {
  "yt-dlp": "CLIPSFARM_YTDLP",
  ffmpeg: "CLIPSFARM_FFMPEG",
  ffprobe: "CLIPSFARM_FFPROBE",
};

// ---------- pinned ffmpeg ----------

/**
 * ffmpeg is only downloaded when none is installed. The build comes from the
 * GitHub release assets of https://github.com/eugeneware/ffmpeg-static. The
 * release tag and the SHA-256 of every `.gz` asset are pinned here; a file whose
 * hash differs is never run.
 */
export const FFMPEG_STATIC_TAG = "b6.1.1";
export const FFMPEG_PINS: Record<string, { bytes: number; sha256: string }> = {
  "darwin-arm64": { bytes: 19246198, sha256: "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa" },
  "darwin-x64": { bytes: 25296431, sha256: "929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106" },
  "linux-x64": { bytes: 29354986, sha256: "bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa" },
  "linux-arm64": { bytes: 25568691, sha256: "754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0" },
  "win32-x64": { bytes: 29581307, sha256: "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77" },
};

// ---------- pure helpers ----------

/** Numeric parts of a yt-dlp version: "2026.08.19" -> [2026,8,19]; nightly "2026.12.06.003813" has a 4th part. */
function versionParts(v: string): number[] {
  return (v.match(/\d+/g) ?? []).map(Number);
}

/** <0, 0, >0 like a sort comparator. Missing trailing parts count as 0. Compares numbers, not strings. */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export interface Platform {
  platform: NodeJS.Platform;
  arch: string;
  /** Linux only: musl libc (Alpine) instead of glibc. */
  musl?: boolean;
}

/** The standalone yt-dlp release asset for a platform. Throws a clear error where none exists. */
export function ytdlpAsset({ platform, arch, musl }: Platform): string {
  if (platform === "darwin") return "yt-dlp_macos"; // one universal binary
  if (platform === "linux" && arch === "x64") return musl ? "yt-dlp_musllinux" : "yt-dlp_linux";
  if (platform === "linux" && arch === "arm64") return musl ? "yt-dlp_musllinux_aarch64" : "yt-dlp_linux_aarch64";
  if (platform === "win32" && arch === "x64") return "yt-dlp.exe";
  if (platform === "win32" && arch === "ia32") return "yt-dlp_x86.exe";
  if (platform === "win32" && arch === "arm64") return "yt-dlp_arm64.exe";
  throw new Error(
    `yt-dlp publishes no standalone binary for ${platform}/${arch}, so clipsfarm can't download it. Install it yourself: ${manualHint("yt-dlp", platform)}`,
  );
}

/** Where the pinned ffmpeg build for this platform lives, or undefined when there is none. */
export function ffmpegPinFor({ platform, arch }: Platform, pins = FFMPEG_PINS): { key: string; url: string; bytes: number; sha256: string } | undefined {
  const key = `${platform}-${arch}`;
  const pin = pins[key];
  return pin && { key, ...pin, url: `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_STATIC_TAG}/ffmpeg-${key}.gz` };
}

/** Parses a `SHA2-256SUMS` file ("<64 hex>  <name>" per line) into name -> lowercase hash. */
export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line);
    if (m) out.set(m[2], m[1].toLowerCase());
  }
  return out;
}

export function manualHint(name: ToolName, platform: NodeJS.Platform = process.platform): string {
  const win = platform === "win32";
  if (name === "yt-dlp") return win ? "winget install yt-dlp.yt-dlp" : "brew install yt-dlp  |  pip install -U yt-dlp";
  return win ? "winget install Gyan.FFmpeg" : "brew install ffmpeg  |  sudo apt install ffmpeg";
}

/**
 * Does this yt-dlp output look like YouTube broke the installed yt-dlp (which a
 * newer yt-dlp usually fixes)? HTTP 429 / "Too Many Requests" is rate limiting:
 * an update can't fix that, so it is deliberately not here.
 */
const BREAKAGE =
  /\b403\b|ffmpeg exited|Sign in to confirm|nsig|Unable to extract|Requested format is not available|Signature extraction failed|Failed to extract any player response|player (?:response|JS)|Precondition check failed/i;
export function isYtdlpBreakage(e: unknown): boolean {
  const text = typeof e === "string" ? e : ((e as { stderr?: string })?.stderr ?? "") + "\n" + ((e as Error)?.message ?? "");
  return BREAKAGE.test(text);
}

/** At most one update check per window across processes. */
export const UPDATE_CHECK_WINDOW_MS = 60 * 60 * 1000;
export function updateCheckDue(lastCheckMs: number | undefined, nowMs: number, windowMs = UPDATE_CHECK_WINDOW_MS): boolean {
  return lastCheckMs === undefined || !Number.isFinite(lastCheckMs) || nowMs - lastCheckMs >= windowMs || nowMs < lastCheckMs;
}

export interface MediaInfo {
  width: number;
  height: number;
  duration: number;
  hasAudio: boolean;
}

/**
 * Reads duration, video size and audio presence from the text `ffmpeg -hide_banner -i <file>`
 * prints to stderr. A fallback for machines without ffprobe. Like ffprobe's
 * width/height it reports the coded size: rotation and sample aspect ratio are not applied.
 */
export function parseFfmpegInfo(output: string): MediaInfo {
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(output);
  const video = /Stream #\d+:\d+[^\n]*?: Video:[^\n]*/.exec(output)?.[0];
  const size = video && /(?<![0-9A-Za-z])(\d{2,5})x(\d{2,5})(?![0-9A-Za-z])/.exec(video);
  if (!video || !size) throw new Error("Clip has no video stream.");
  if (!dur) throw new Error("Could not read the clip's duration.");
  return {
    width: Number(size[1]),
    height: Number(size[2]),
    duration: Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]),
    hasAudio: /Stream #\d+:\d+[^\n]*?: Audio:/.test(output),
  };
}

// ---------- downloading ----------

/** Streams a response body to `part` and returns its SHA-256. */
async function fetchToFile(fetchFn: FetchFn, url: string, part: string, onStart: (bytes?: number) => void): Promise<string> {
  const res = await fetchFn(url);
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
  const len = Number(res.headers.get("content-length"));
  onStart(Number.isFinite(len) && len > 0 ? len : undefined);
  const hash = createHash("sha256");
  await pipeline(
    Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream),
    async function* (src: AsyncIterable<Buffer>) {
      for await (const chunk of src) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(part),
  );
  return hash.digest("hex");
}

/** The calls `replaceFile` makes, replaceable in tests. */
export interface ReplaceIo {
  rename: (from: string, to: string) => Promise<unknown>;
  rm: (file: string) => Promise<unknown>;
  exists: (file: string) => boolean;
  platform: NodeJS.Platform;
}

/**
 * Renames over `dest`. Windows can't overwrite a running .exe but can rename it away first.
 * If the new file then can't be moved in, the old one is put back, so `to` is never left empty.
 */
export async function replaceFile(from: string, to: string, io: Partial<ReplaceIo> = {}): Promise<void> {
  const fs: ReplaceIo = { rename, rm: (f) => rm(f, { force: true }), exists: existsSync, platform: process.platform, ...io };
  try {
    await fs.rename(from, to);
  } catch (e) {
    if (fs.platform !== "win32" || !fs.exists(to)) throw e;
    // A name of our own, so two installers never fight over one `.old`.
    const old = `${to}.${process.pid}-${randomBytes(4).toString("hex")}.old`;
    await fs.rename(to, old);
    try {
      await fs.rename(from, to);
    } catch (e2) {
      await fs.rename(old, to).catch(() => {});
      throw e2;
    }
    await fs.rm(old).catch(() => {});
  }
}

interface InstallSpec {
  fetchFn: FetchFn;
  url: string;
  sha256: string;
  dest: string;
  /** The download is gzip-compressed; unpack it after the hash matches. */
  gunzip?: boolean;
  platform: NodeJS.Platform;
  onStart: (bytes?: number) => void;
  /** Runs the verified file once before it replaces `dest`; throws if it can't run. */
  smoke?: (file: string) => Promise<unknown>;
}

/**
 * Download -> verify -> (unpack) -> chmod -> smoke-test -> atomic rename.
 * The file is never executed before its hash matches. Every process uses its own
 * temp name, so two racing installs can't corrupt `dest`: the last rename wins
 * and both renamed files are complete and verified.
 */
export async function installVerified(spec: InstallSpec): Promise<void> {
  const ext = path.extname(spec.dest);
  const base = spec.dest.slice(0, spec.dest.length - ext.length);
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const part = `${base}.${tag}.part${ext}`;
  const raw = `${part}.dl`;
  await mkdir(path.dirname(spec.dest), { recursive: true });
  try {
    const got = await fetchToFile(spec.fetchFn, spec.url, spec.gunzip ? raw : part, spec.onStart);
    if (got !== spec.sha256.toLowerCase())
      throw new Error(`Checksum mismatch for ${spec.url}: expected ${spec.sha256}, got ${got}. The download was discarded and was not run.`);
    if (spec.gunzip) await pipeline(createReadStream(raw), createGunzip(), createWriteStream(part));
    if (spec.platform !== "win32") await chmod(part, 0o755);
    if (spec.smoke) await spec.smoke(part);
    await replaceFile(part, spec.dest);
  } finally {
    await unlink(part).catch(() => {});
    await unlink(raw).catch(() => {});
  }
}

// ---------- the toolbox ----------

export interface ToolDeps {
  binDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  musl: boolean;
  fetch: FetchFn;
  now: () => number;
  /** Progress messages. Always stderr in production: stdout is the MCP channel. */
  log: (msg: string) => void;
  /** Pinned ffmpeg builds by "<platform>-<arch>". Tests inject their own. */
  ffmpegPins: typeof FFMPEG_PINS;
  /** Runs `file args` and resolves with stdout. Rejects on failure. */
  run: (file: string, args: string[]) => Promise<string>;
}

function realRun(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = startProgram(file, args, { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL", windowsHide: true });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    // Stopped by the time limit: something it started may still hold the pipes, and `close` would wait for that.
    p.on("exit", (_code, signal) => void (signal && (p.stdout.destroy(), p.stderr.destroy())));
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${file} exited ${code}: ${err.trim().split("\n").slice(-1)[0]}`))));
  });
}

function detectMusl(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const header = (process.report?.getReport() as unknown as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
    return !header?.glibcVersionRuntime;
  } catch {
    return false;
  }
}

export function realDeps(): ToolDeps {
  return {
    binDir: path.join(HOME, "bin"),
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    musl: detectMusl(),
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    log: (m) => console.error(m),
    ffmpegPins: FFMPEG_PINS,
    run: realRun,
  };
}

const truthy = (v: string | undefined) => v !== undefined && !/^(|0|false|no|off)$/i.test(v.trim());

export type Channel = "stable" | "nightly";
const REPOS: Record<Channel, string> = { stable: "yt-dlp/yt-dlp", nightly: "yt-dlp/yt-dlp-nightly-builds" };

export interface Resolved {
  path: string;
  source: "env" | "system" | "managed";
  version?: string;
}

interface StageResult {
  channel: Channel;
  latest?: string;
  installed?: boolean;
  throttled?: boolean;
  error?: string;
}

const mb = (n?: number) => (n ? `${(n / 1e6).toFixed(1)} MB` : "size unknown");

export function createTools(overrides: Partial<ToolDeps> = {}) {
  const d: ToolDeps = { ...realDeps(), ...overrides };
  const win = d.platform === "win32";
  const resolved = new Map<ToolName, Promise<Resolved>>();
  const installs = new Map<string, Promise<unknown>>();
  const stages = new Map<Channel, Promise<StageResult>>();
  let claim: Promise<boolean> | undefined;

  const autoInstall = () => !truthy(configEnv("CLIPSFARM_NO_AUTO_INSTALL", d.env));
  const managedPath = (name: ToolName) => path.join(d.binDir, name + (win ? ".exe" : ""));
  const isFile = (f: string) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  };
  const once = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    let p = installs.get(key) as Promise<T> | undefined;
    if (!p) {
      p = fn().finally(() => installs.delete(key));
      installs.set(key, p);
    }
    return p;
  };

  function channel(): Channel {
    const v = (configEnv("CLIPSFARM_YTDLP_CHANNEL", d.env) ?? "stable").trim().toLowerCase();
    if (v === "" || v === "stable") return "stable";
    if (v === "nightly") return "nightly";
    throw new Error(`CLIPSFARM_YTDLP_CHANNEL must be "stable" or "nightly" (got "${v}").`);
  }

  function findOnPath(name: ToolName): string | undefined {
    const exts = win ? [".exe"] : [""];
    for (const dir of (d.env.PATH ?? d.env.Path ?? "").split(path.delimiter).filter(Boolean))
      for (const ext of exts) {
        const f = path.join(dir, name + ext);
        if (isFile(f)) return f;
      }
    return undefined;
  }

  const explicit = (name: ToolName) => configEnv(ENV_OVERRIDE[name], d.env)?.trim() || undefined;

  /** Is the tool available right now (explicit path, PATH, or a managed copy)? Never downloads. */
  function hasTool(name: ToolName): boolean {
    return explicit(name) !== undefined || findOnPath(name) !== undefined || isFile(managedPath(name));
  }

  async function versionOf(file: string, name: ToolName): Promise<string | undefined> {
    try {
      const out = (await d.run(file, [name === "yt-dlp" ? "--version" : "-version"])).trim();
      if (name === "yt-dlp") return out.split("\n")[0].trim() || undefined;
      return /version\s+(\S+)/.exec(out)?.[1];
    } catch {
      return undefined;
    }
  }

  // ----- yt-dlp install / update -----

  async function latestTag(ch: Channel): Promise<string> {
    const res = await d.fetch(`https://github.com/${REPOS[ch]}/releases/latest`, { redirect: "manual" });
    const m = /\/releases\/tag\/([^/?#]+)/.exec(res.headers.get("location") ?? res.url ?? "");
    if (!m) throw new Error(`Could not find the latest ${ch} yt-dlp release (HTTP ${res.status}).`);
    return decodeURIComponent(m[1]);
  }

  /** Installs the newest yt-dlp of a channel as the managed copy. Returns its version. */
  function installYtdlp(ch: Channel, knownTag?: string): Promise<string> {
    return once("yt-dlp", async () => {
      const asset = ytdlpAsset({ platform: d.platform, arch: d.arch, musl: d.musl });
      const tag = knownTag ?? (await latestTag(ch));
      const base = `https://github.com/${REPOS[ch]}/releases/download/${encodeURIComponent(tag)}`;
      const sumsRes = await d.fetch(`${base}/SHA2-256SUMS`);
      if (!sumsRes.ok) throw new Error(`Could not fetch the yt-dlp checksum file: HTTP ${sumsRes.status}.`);
      const sha = parseChecksums(await sumsRes.text()).get(asset);
      if (!sha) throw new Error(`The yt-dlp ${tag} checksum file has no entry for ${asset}.`);
      const dest = managedPath("yt-dlp");
      await installVerified({
        fetchFn: d.fetch,
        url: `${base}/${asset}`,
        sha256: sha,
        dest,
        platform: d.platform,
        onStart: (n) => d.log(`clipsfarm: downloading yt-dlp ${tag} (${mb(n)}) to ${dest} ...`),
        smoke: async (f) => {
          if (!(await versionOf(f, "yt-dlp"))) throw new Error(`The downloaded yt-dlp ${tag} does not run on this machine (${asset}). Install yt-dlp yourself: ${manualHint("yt-dlp", d.platform)}`);
        },
      });
      d.log(`clipsfarm: installed yt-dlp ${tag}`);
      resolved.delete("yt-dlp");
      return tag;
    });
  }

  function installFfmpeg(): Promise<void> {
    return once("ffmpeg", async () => {
      const pin = ffmpegPinFor({ platform: d.platform, arch: d.arch }, d.ffmpegPins);
      if (!pin)
        throw new Error(`clipsfarm has no ffmpeg build for ${d.platform}/${d.arch}. Install ffmpeg yourself: ${manualHint("ffmpeg", d.platform)}`);
      const dest = managedPath("ffmpeg");
      await installVerified({
        fetchFn: d.fetch,
        url: pin.url,
        sha256: pin.sha256,
        dest,
        gunzip: true,
        platform: d.platform,
        onStart: (n) => d.log(`clipsfarm: downloading ffmpeg (static build ${FFMPEG_STATIC_TAG}, ${mb(n ?? pin.bytes)} compressed) to ${dest} ...`),
        smoke: async (f) => {
          if (!(await versionOf(f, "ffmpeg"))) throw new Error(`The downloaded ffmpeg does not run on this machine. Install ffmpeg yourself: ${manualHint("ffmpeg", d.platform)}`);
        },
      });
      d.log("clipsfarm: installed ffmpeg");
      resolved.delete("ffmpeg");
    });
  }

  // ----- resolution -----

  function missing(name: ToolName): Error {
    const why = autoInstall() ? "" : " Automatic downloads are off (CLIPSFARM_NO_AUTO_INSTALL).";
    return new Error(
      name === "ffprobe"
        ? "ffprobe was not found."
        : `${name} was not found.${why} Install it: ${manualHint(name, d.platform)}`,
    );
  }

  async function resolveUncached(name: ToolName): Promise<Resolved> {
    const env = explicit(name);
    if (env) return { path: env, source: "env" };
    const sys = findOnPath(name);
    const managed = isFile(managedPath(name)) ? managedPath(name) : undefined;
    if (name === "yt-dlp") {
      if (sys && managed) {
        const [vs, vm] = await Promise.all([versionOf(sys, name), versionOf(managed, name)]);
        // The newer one wins. A tie, or an unreadable version, favours the system copy.
        if (vm && (!vs || compareVersions(vm, vs) > 0)) return { path: managed, source: "managed", version: vm };
        return { path: sys, source: "system", version: vs };
      }
      if (sys) return { path: sys, source: "system" };
      if (managed) return { path: managed, source: "managed" };
    } else {
      if (sys) return { path: sys, source: "system" };
      if (managed) return { path: managed, source: "managed" };
    }
    if (name === "ffprobe" || !autoInstall()) throw missing(name);
    if (name === "yt-dlp") await installYtdlp(channel());
    else await installFfmpeg();
    return { path: managedPath(name), source: "managed" };
  }

  /** Which executable to run for a tool, with the version when it had to be compared. Cached per process. */
  function resolve(name: ToolName): Promise<Resolved> {
    let p = resolved.get(name);
    if (!p) {
      p = resolveUncached(name);
      resolved.set(name, p);
      p.catch(() => resolved.get(name) === p && resolved.delete(name)); // never cache a failure
    }
    return p;
  }

  const resolveTool = async (name: ToolName) => (await resolve(name)).path;
  const invalidate = (name?: ToolName) => (name ? resolved.delete(name) : resolved.clear());

  const versioned = new WeakSet<Resolved>();
  /** Like resolve(), but with the version filled in (asked of the binary once, then remembered on the cached entry). */
  async function resolvedVersion(name: ToolName): Promise<Resolved> {
    const r = await resolve(name);
    if (!r.version && !versioned.has(r)) {
      versioned.add(r);
      r.version = await versionOf(r.path, name);
    }
    return r;
  }

  // ----- self-heal -----

  const stampFile = () => path.join(d.binDir, "update-check");
  const readStamp = (): number | undefined => {
    try {
      return Number(readFileSync(stampFile(), "utf8").trim());
    } catch {
      return undefined;
    }
  };

  /** True when this process may check for updates: not throttled by another process within the hour. Decided once. */
  function claimCheck(): Promise<boolean> {
    return (claim ??= (async () => {
      if (!updateCheckDue(readStamp(), d.now())) return false;
      await mkdir(d.binDir, { recursive: true });
      await writeFile(stampFile(), String(d.now())).catch(() => {});
      return true;
    })());
  }

  function stage(ch: Channel): Promise<StageResult> {
    let p = stages.get(ch);
    if (!p) {
      p = (async (): Promise<StageResult> => {
        try {
          if (!(await claimCheck())) return { channel: ch, throttled: true };
          const latest = await latestTag(ch);
          const cur = (await resolvedVersion("yt-dlp")).version;
          if (cur && compareVersions(latest, cur) <= 0) return { channel: ch, latest, installed: false };
          await installYtdlp(ch, latest);
          return { channel: ch, latest, installed: true };
        } catch (e) {
          return { channel: ch, error: (e as Error).message };
        }
      })();
      stages.set(ch, p);
    }
    return p;
  }

  function healHint(usedVersion: string | undefined, finalVersion: string | undefined, results: StageResult[], pinned: boolean): string {
    const ver = finalVersion ?? usedVersion;
    if (pinned)
      return " — try updating yt-dlp (`yt-dlp -U`, `brew upgrade yt-dlp`, or `pip install -U yt-dlp`). Automatic updates are off" + (autoInstall() ? ` because CLIPSFARM_YTDLP points at a specific yt-dlp${ver ? ` (${ver})` : ""}.` : " (CLIPSFARM_NO_AUTO_INSTALL).");
    if (results.some((r) => r.throttled))
      return ` — yt-dlp ${ver ?? "(unknown version)"} was used. clipsfarm already looked for a newer yt-dlp less than an hour ago and found nothing that helped, so this is likely YouTube blocking or rate limiting this network. Try again later.`;
    const failed = results.find((r) => r.error);
    if (failed)
      return ` — yt-dlp ${ver ?? "(unknown version)"} was used. clipsfarm tried to look for a newer yt-dlp but could not (${failed.error}). Update it yourself: \`yt-dlp -U\`, \`brew upgrade yt-dlp\`, or \`pip install -U yt-dlp\`.`;
    const upgraded = usedVersion && finalVersion && usedVersion !== finalVersion ? `clipsfarm updated yt-dlp ${usedVersion} → ${finalVersion} and retried. ` : "";
    return ` — ${upgraded}yt-dlp ${ver ?? "(unknown version)"} is already the newest available (stable and nightly were checked), so the cause is likely YouTube blocking or rate limiting this network. Try again later or from another network.`;
  }

  /**
   * Runs a yt-dlp call. If it fails with a YouTube-breakage signature, looks once per
   * process (and once per hour across processes) for a newer stable release, then for
   * the newest nightly, installing each as the managed copy and retrying the call once
   * after each install. If nothing helps, rethrows the ORIGINAL error with an accurate hint.
   */
  async function healYtdlp<T>(run: () => Promise<T>, onBinaryChanged: () => void = () => {}): Promise<T> {
    // Only the cheap resolution up front; the version is asked for if the call fails.
    const before = await resolve("yt-dlp").catch(() => undefined);
    try {
      return await run();
    } catch (original) {
      if (!isYtdlpBreakage(original)) throw original;
      const first = before && (await resolvedVersion("yt-dlp").catch(() => before));
      let current = first;
      const results: StageResult[] = [];
      const pinned = !autoInstall() || before?.source === "env"; // no automatic updates: the user chose the binary or opted out
      if (!pinned) {
        const order: Channel[] = channel() === "nightly" ? ["nightly"] : ["stable", "nightly"];
        for (const ch of order) {
          results.push(await stage(ch));
          invalidate("yt-dlp"); // another process (or stage) may have changed the managed copy
          const now = await resolvedVersion("yt-dlp").catch(() => undefined);
          if (now && (now.path !== current?.path || now.version !== current?.version)) {
            current = now;
            onBinaryChanged();
            try {
              return await run();
            } catch (e) {
              if (!isYtdlpBreakage(e)) throw e;
            }
          }
        }
      }
      const err = new Error(`${(original as Error).message}${healHint(first?.version, current?.version, results, pinned)}`);
      Object.assign(err, { stderr: (original as { stderr?: string }).stderr });
      throw err;
    }
  }

  // ----- setup -----

  const tail = (name: ToolName, r: Resolved) =>
    `${name}${r.version ? ` ${r.version}` : ""}  (${r.source === "env" ? `from ${ENV_OVERRIDE[name]}` : r.source}: ${r.path})`;

  /**
   * `clipsfarm setup`: report each tool, install what is missing, update the managed
   * yt-dlp. Returns true when clipping can work (yt-dlp and ffmpeg both usable).
   */
  async function setup(print: (line: string) => void): Promise<boolean> {
    let ok = true;
    for (const name of TOOL_NAMES) {
      try {
        let r = await resolvedVersion(name);
        if (name === "yt-dlp" && r.source === "managed" && autoInstall()) {
          const ch = channel();
          try {
            const latest = await latestTag(ch);
            if (r.version && compareVersions(latest, r.version) > 0) {
              await installYtdlp(ch, latest);
              print(`↑ updated managed yt-dlp ${r.version} → ${latest}`);
              invalidate("yt-dlp");
              r = await resolvedVersion("yt-dlp");
            }
          } catch (e) {
            print(`– could not check for a newer yt-dlp: ${(e as Error).message}`);
          }
        }
        print(`✓ ${tail(name, r)}`);
      } catch (e) {
        if (name === "ffprobe") print("– ffprobe  (optional: clipsfarm reads clip details with ffmpeg instead)");
        else {
          ok = false;
          print(`✗ ${name}  →  ${(e as Error).message}`);
        }
      }
    }
    return ok;
  }

  // ----- ffmpeg-based media info (no ffprobe) -----

  /** Runs `ffmpeg -hide_banner -i file` and parses what it prints. Its exit code is 1 by design (no output file). */
  async function mediaInfo(file: string): Promise<MediaInfo> {
    const bin = await resolveTool("ffmpeg");
    const text = await new Promise<string>((res, rej) => {
      const p = startProgram(bin, ["-hide_banner", "-i", file], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (c) => (err += c));
      p.on("error", (e) => rej(new Error(`Failed to run ffmpeg: ${e.message}`)));
      p.on("close", () => res(err));
    });
    return parseFfmpegInfo(text);
  }

  /**
   * yt-dlp runs ffmpeg itself (section downloads, audio extraction, merging) and only
   * looks on PATH. When clipsfarm's ffmpeg is a managed copy or an explicit CLIPSFARM_FFMPEG
   * path, this returns it for `--ffmpeg-location`. Undefined when the PATH copy is in use,
   * when no ffmpeg exists and none is needed (`needed: false`), or when it can't be had.
   */
  async function ffmpegLocation(needed: boolean): Promise<string | undefined> {
    if (!needed && !hasTool("ffmpeg")) return undefined;
    const r = await resolve("ffmpeg").catch(() => undefined);
    return r && r.source !== "system" ? r.path : undefined;
  }

  return { resolve, resolveTool, hasTool, ffmpegLocation, invalidate, healYtdlp, setup, mediaInfo, installYtdlp, installFfmpeg, managedPath, autoInstall };
}

// ---------- the process-wide instance ----------

let instance: ReturnType<typeof createTools> | undefined;
const tools = () => (instance ??= createTools());

/** The executable to run for yt-dlp, ffmpeg or ffprobe. May download yt-dlp / ffmpeg on first use. */
export const resolveTool = (name: ToolName) => tools().resolveTool(name);
/** Sync check: is there an explicit path, a PATH copy or a managed copy? Never downloads. */
export const hasTool = (name: ToolName) => tools().hasTool(name);
export const healYtdlp = <T>(run: () => Promise<T>, onBinaryChanged?: () => void) => tools().healYtdlp(run, onBinaryChanged);
export const setupTools = (print: (line: string) => void) => tools().setup(print);
export const ffmpegLocation = (needed: boolean) => tools().ffmpegLocation(needed);
export const mediaInfo = (file: string) => tools().mediaInfo(file);
