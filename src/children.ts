/**
 * The programs clipsfarm has started, so a command that ends early (`clipsfarm live`) can stop them all.
 * This file imports nothing from clipsfarm: core.ts and tools.ts both use it.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/** Started and not over yet. After `shieldChildren` a program is over when its whole process group is. */
const running = new Set<ChildProcess>();
let ownGroups = false;
/** Set by `killChildren`: this process is about to end, so nothing more is started (a retry, say). */
let quitting = false;
/** How long `killChildren` lets programs end by themselves before it kills them. */
const QUIT_GRACE_MS = 1500;
/** How often a group whose first program has ended is asked whether anything in it is left. */
const GROUP_CHECK_MS = 1000;

/** `spawn`, for every program `killChildren` must be able to stop. */
export const startProgram = ((cmd: string, args: string[], options: SpawnOptions): ChildProcess => {
  if (quitting) throw Object.assign(new Error(`${cmd} was not started: clipsfarm is stopping`), { aborted: true });
  const p = spawn(cmd, args, { ...options, detached: ownGroups });
  if (p.pid !== undefined) {
    running.add(p);
    p.on("exit", () => forgetWhenOver(p));
  }
  return p;
}) as typeof spawn;

/** A program can end before one it started. Its group is dropped soon after it is empty: the system may then give its number to another program. */
function forgetWhenOver(p: ChildProcess): void {
  if (send(p, 0)) setTimeout(() => forgetWhenOver(p), GROUP_CHECK_MS).unref();
  else running.delete(p);
}

/** Sends the signal (0 only asks) and says whether anything was left to get it. */
function send(p: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (ownGroups) {
    try {
      return process.kill(-p.pid!, signal);
    } catch {
      return false;
    }
  }
  if (p.exitCode !== null || p.signalCode !== null) return false;
  if (signal) killTree(p, signal);
  return true;
}

/**
 * Stops a child. On Windows `taskkill /T /F` ends the child and everything it started (npm's `.cmd` shims run
 * through a shell, and killing only the shell leaves the real program running). Everywhere else it is `p.kill(signal)`.
 */
export function killTree(p: ChildProcess, signal?: NodeJS.Signals): void {
  // A child that never started has no pid, and `kill()` on it can signal this very process: nothing to stop.
  if (p.pid === undefined) return;
  if (process.platform === "win32") {
    try {
      const k = spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      // taskkill could not be started, or ran and failed (a setup that denies the tree kill): end at least the child itself.
      k.on("error", () => p.kill());
      k.on("exit", (code) => {
        if (code !== 0) p.kill();
      });
      return;
    } catch {
      /* fall back to killing the child itself */
    }
    p.kill();
  } else p.kill(signal);
}

/**
 * From now on a Ctrl+C in the terminal reaches clipsfarm alone. By default the terminal also sends it to every program
 * clipsfarm started, which would end a render that is meant to finish. Whoever calls this must stop those programs with
 * `killChildren` when it quits early, and call this before it starts any. Does nothing on Windows, where such a program
 * would open a window of its own.
 */
export function shieldChildren(): void {
  ownGroups = process.platform !== "win32";
}

/**
 * For a process about to end: stops every program started with `startProgram` and, after `shieldChildren` or on Windows,
 * what those started themselves (yt-dlp runs ffmpeg). SIGTERM first, then SIGKILL for whatever is still there a moment later.
 */
export async function killChildren(): Promise<void> {
  quitting = true;
  const left = [...running].filter((p) => send(p, "SIGTERM"));
  const until = Date.now() + QUIT_GRACE_MS;
  while (Date.now() < until && left.some((p) => send(p, 0))) await new Promise((r) => setTimeout(r, 25));
  for (const p of left) send(p, "SIGKILL");
}
