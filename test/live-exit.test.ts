import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const skip = process.platform === "win32" && "uses sh and process groups";
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs the fixture in its own process group, as a terminal does, so `ctrlC` reaches the programs it started too. */
function start(scenario: string, into = "") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-exit-"));
  const command = `'${process.execPath}' --import tsx test/fixtures/live-cli.ts ${scenario} '${dir}'`;
  const p = spawn("sh", ["-c", into ? `${command} | ${into}` : `exec ${command}`], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CLIPSFARM_HOME: path.join(dir, "home"), CLIPSFARM_NO_NOTIFY: "1" },
  });
  let out = "";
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
    cutting: async () => {
      for (let i = 0; i < 400 && !existsSync(path.join(dir, "cutting")); i++) await pause(50);
      await pause(300);
    },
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

  test("a clip that never finishes does not keep the command open", { skip }, async () => {
    const r = start("stuck");
    r.read();
    assert.equal(await r.closed, 0, r.out());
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
