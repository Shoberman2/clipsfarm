import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const skip = process.platform === "win32" && "uses sh and process groups";
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A yt-dlp that hangs and ignores every signal but SIGKILL (for 20 s, so a failed test leaves nothing behind). It notes its process id. */
const STUBBORN = `#!/bin/sh
case "$*" in *--version*) echo 2026.12.01; exit;; *--help*) echo usage; exit;; esac
trap '' INT TERM HUP
here=$(dirname "$0")
if [ "$1" = both ]; then sh "$0" child & fi
echo $$ >> "$here/pids"
i=0; while [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done
`;
/** Windows' taskkill, for the one scenario that runs as if on Windows: "/pid <pid> /T /F" ends the program and what it started. */
const TASKKILL = `#!/bin/sh
here=$(dirname "$0")
echo "$@" >> "$here/taskkill.log"
kill -9 $(cat "$here/pids")
`;

/** Runs the fixture in its own process group, as a terminal does, so `ctrlC` reaches the programs it started too. */
function start(scenario: string, into = "") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-exit-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "yt-dlp"), STUBBORN, { mode: 0o755 });
  writeFileSync(path.join(bin, "taskkill"), TASKKILL, { mode: 0o755 });
  // The same stubborn program as the `claude` command and, in one scenario, as clipsfarm's own yt-dlp, which then hangs when asked for its version.
  const hangs = `#!/bin/sh\nexec sh '${path.join(bin, "yt-dlp")}' hang\n`;
  writeFileSync(path.join(bin, "claude"), hangs, { mode: 0o755 });
  if (scenario === "lookup-versions") {
    mkdirSync(path.join(dir, "home", "bin"), { recursive: true });
    writeFileSync(path.join(dir, "home", "bin", "yt-dlp"), hangs, { mode: 0o755 });
  }
  const command = `'${process.execPath}' --import tsx test/fixtures/live-cli.ts ${scenario} '${dir}'`;
  const p = spawn("sh", ["-c", into ? `${command} | ${into}` : `exec ${command}`], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CLIPSFARM_HOME: path.join(dir, "home"), CLIPSFARM_NO_NOTIFY: "1", PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  let out = "";
  const pids = () => (existsSync(path.join(bin, "pids")) ? readFileSync(path.join(bin, "pids"), "utf8").trim().split("\n").map(Number) : []);
  const read = () => {
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
  };
  const limit = setTimeout(() => process.kill(-p.pid!, "SIGKILL"), 40_000);
  const closed = new Promise<number | null>((r) => p.on("close", (code) => (clearTimeout(limit), r(code))));
  return {
    dir,
    read,
    closed,
    out: () => out,
    has: (f: string) => existsSync(path.join(dir, f)),
    ctrlC: () => process.kill(-p.pid!, "SIGINT"),
    /** To the command alone, as `kill` does. */
    kill: (signal: NodeJS.Signals) => p.kill(signal),
    /** Waits until `n` stubborn programs run. */
    stubborn: async (n: number) => {
      for (let i = 0; i < 400 && pids().length < n; i++) await pause(50);
      assert.equal(pids().length, n, out);
    },
    /** The stubborn programs still there. The system may take a moment to clear one that was killed. */
    left: async () => {
      const alive = () => pids().filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } });
      for (let i = 0; i < 40 && alive().length; i++) await pause(50);
      return alive();
    },
    cutting: async () => {
      for (let i = 0; i < 400 && !existsSync(path.join(dir, "cutting")); i++) await pause(50);
      await pause(300);
    },
    /** Nobody reads what the command prints any more. */
    hangUp: () => (p.stdout.destroy(), p.stderr.destroy()),
    clean: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// Each one waits for a fake render, so they run side by side.
describe("clipsfarm live ends without losing work", { concurrency: 3 }, () => {
  test("a clip that takes longer than the follow waits for is still finished and recorded before the command ends", { skip }, async () => {
    const r = start("slow");
    r.read();
    assert.equal(await r.closed, 0, r.out());
    assert.match(r.out(), /Clip ready/);
    assert.match(r.out(), /1 clip made/);
    assert.equal(readFileSync(path.join(r.dir, "recorded"), "utf8"), "with clip");
    r.clean();
  });

  test("Ctrl+C in a terminal lets the clip being rendered finish", { skip }, async () => {
    const r = start("slow");
    r.read();
    await r.cutting();
    r.ctrlC();
    assert.equal(await r.closed, 0, r.out());
    assert.match(r.out(), /Stopping: finishing clips/);
    assert.doesNotMatch(r.out(), /failed/i);
    assert.match(r.out(), /1 clip made/);
    assert.ok(r.has("recorded"));
    r.clean();
  });

  test("Ctrl+C also ends the program the output is piped into: the clip is still finished", { skip }, async () => {
    const r = start("slow", "cat");
    r.read();
    await r.cutting();
    r.ctrlC();
    await r.closed;
    assert.ok(r.has("recorded"), r.out());
    assert.doesNotMatch(r.out(), /EPIPE/);
    r.clean();
  });

  test("a second Ctrl+C quits at once and stops the programs that were running", { skip }, async () => {
    const r = start("slow");
    r.read();
    await r.cutting();
    r.ctrlC();
    await pause(300);
    const t0 = Date.now();
    r.ctrlC();
    assert.equal(await r.closed, 130, r.out());
    assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
    await pause(3500);
    assert.ok(!r.has("clip.mp4"), "the render went on after the command had quit");
    r.clean();
  });

  for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]] as const)
    test(`${signal} ends the command and every program it was running, also one that ignores it`, { skip }, async () => {
      const r = start("stubborn");
      r.read();
      await r.stubborn(2);
      r.kill(signal);
      assert.equal(await r.closed, code, r.out());
      assert.deepEqual(await r.left(), []);
      assert.doesNotMatch(r.out(), /clips? made/);
      r.clean();
    });

  test("a second Ctrl+C also stops programs that ignore it", { skip }, async () => {
    const r = start("stubborn");
    r.read();
    await r.stubborn(2);
    r.ctrlC();
    await pause(300);
    r.ctrlC();
    assert.equal(await r.closed, 130, r.out());
    assert.deepEqual(await r.left(), []);
    r.clean();
  });

  test("SIGTERM also ends the AI picker's claude", { skip }, async () => {
    const r = start("claude");
    r.read();
    await r.stubborn(1);
    r.kill("SIGTERM");
    assert.equal(await r.closed, 143, r.out());
    assert.deepEqual(await r.left(), []);
    r.clean();
  });

  test("Ctrl+C while yt-dlp is asked for its version ends that yt-dlp too", { skip }, async () => {
    const r = start("lookup-versions");
    r.read();
    await r.stubborn(1);
    r.ctrlC();
    assert.equal(await r.closed, 130, r.out());
    assert.deepEqual(await r.left(), []);
    r.clean();
  });

  test("a program left running by one that has ended is stopped when the command ends", { skip }, async () => {
    const r = start("leftover");
    r.read();
    assert.equal(await r.closed, 0, r.out());
    await r.stubborn(1);
    assert.deepEqual(await r.left(), []);
    assert.match(r.out(), /1 clip made/);
    r.clean();
  });

  test("on Windows a second Ctrl+C ends the programs with taskkill", { skip }, async () => {
    const r = start("windows");
    r.read();
    await r.stubborn(2);
    r.ctrlC();
    await pause(300);
    r.ctrlC();
    assert.equal(await r.closed, 130, r.out());
    assert.deepEqual(await r.left(), []);
    const asked = /^\/pid (\d+) \/T \/F$/m.exec(readFileSync(path.join(r.dir, "bin", "taskkill.log"), "utf8"));
    assert.ok(readFileSync(path.join(r.dir, "bin", "pids"), "utf8").split("\n").includes(String(asked?.[1])));
    r.clean();
  });

  test("Ctrl+C while the stream is still being looked up stops yt-dlp too", { skip }, async () => {
    const r = start("lookup");
    r.read();
    await r.stubborn(1);
    r.ctrlC();
    assert.equal(await r.closed, 130, r.out());
    assert.deepEqual(await r.left(), []);
    r.clean();
  });

  test("a first lookup that hangs ends with an error, and yt-dlp with it", { skip }, async () => {
    const r = start("lookup-limit");
    r.read();
    assert.equal(await r.closed, 1, r.out());
    assert.match(r.out(), /The metadata lookup timed out after 90 s/);
    assert.deepEqual(await r.left(), []);
    r.clean();
  });

  test("the exit code is 1 when the only clip failed", { skip }, async () => {
    const r = start("fails");
    r.read();
    assert.equal(await r.closed, 1, r.out());
    assert.match(r.out(), /0 clips made/);
    r.clean();
  });

  test("a reader that keeps the pipe open and takes nothing does not keep a finished command open", { skip }, async () => {
    const code = "import('./src/core.ts').then((c) => { process.stdout.write('x'.repeat(1e6)); return c.exitWhenPrinted(3, 300); })";
    const p = spawn(process.execPath, ["--import", "tsx", "-e", code], { stdio: ["ignore", "pipe", "ignore"] });
    const limit = setTimeout(() => p.kill("SIGKILL"), 10_000);
    assert.equal(await new Promise((r) => p.on("exit", r)), 3);
    clearTimeout(limit);
    p.stdout.destroy();
  });

  test("a warning that nobody can read any more does not end the command with a clip unfinished", { skip }, async () => {
    const r = start("warn");
    await r.cutting();
    r.hangUp();
    assert.equal(await r.closed, 0);
    assert.ok(r.has("recorded") && r.has("clip.mp4"));
    r.clean();
  });

  test("a clip that never finishes does not keep the command open", { skip }, async () => {
    const r = start("stuck");
    r.read();
    assert.equal(await r.closed, 1, r.out());
    assert.match(r.out(), /Gave up on 1 clip that never finished/);
    assert.match(r.out(), /0 clips made/);
    r.clean();
  });

  test("everything printed arrives even when the reader is slow", { skip }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-exit-"));
    const out = path.join(dir, "out.txt");
    const env = { ...process.env, CLIPSFARM_HOME: path.join(dir, "home"), CLIPSFARM_NO_NOTIFY: "1" };
    const late = (command: string) => new Promise((done) => spawn("sh", ["-c", `${command} | (sleep 4; cat > '${out}')`], { env, stdio: "ignore" }).on("close", done));
    await late(`'${process.execPath}' --import tsx test/fixtures/live-cli.ts flush '${dir}'`);
    const live = readFileSync(out, "utf8");
    assert.ok(live.length > 440_000, `only ${live.length} characters arrived`);
    assert.match(live, /1 clip made/);
    // The same for the error every other command ends with.
    await late(`'${process.execPath}' --import tsx src/cli.ts watch ${"x".repeat(100_000)} 2>&1`);
    assert.match(readFileSync(out, "utf8"), /^Error: Unknown watch command "x{100000}"\. Try: add, .*daemon\n$/);
    rmSync(dir, { recursive: true, force: true });
  });
});
