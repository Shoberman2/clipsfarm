import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function run(args: string[], home: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, CLIPSFARM_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    // A command that starts a server instead of printing the help would never exit by itself.
    const timer = setTimeout(() => p.kill("SIGKILL"), 20_000);
    p.on("error", reject);
    p.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

test("--help after a command prints the help and exits instead of running the command", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "cf-cli-"));
  try {
    for (const args of [["review", "--help"], ["live", "--help"], ["mcp", "-h"]]) {
      const r = await run(args, home);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.out.slice(0, 200)}`);
      assert.match(r.out, /clipsfarm review \[--port N\]/);
      assert.doesNotMatch(r.out, /127\.0\.0\.1|localhost/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
