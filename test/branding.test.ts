import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const json = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

test("renamed npm package metadata keeps the former executable alias", () => {
  const pkg = json("package.json");
  const lock = json("package-lock.json");
  assert.equal(pkg.name, "clipsfarm");
  assert.equal(pkg.bin.clipsfarm, "dist/cli.js");
  assert.equal(pkg.bin.clipswarm, pkg.bin.clipsfarm);
  assert.equal(pkg.mcpName, "io.github.Shoberman2/clipsfarm");
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.packages[""].name, pkg.name);
  assert.deepEqual(lock.packages[""].bin, pkg.bin);
});

test("MCP registry and Claude plugin identities use the new name", () => {
  const registry = json("server.json");
  const marketplace = json(".claude-plugin/marketplace.json");
  const plugin = json("plugins/clipsfarm/.claude-plugin/plugin.json");
  assert.equal(registry.name, "io.github.Shoberman2/clipsfarm");
  assert.equal(registry.packages[0].identifier, "clipsfarm");
  assert.equal(marketplace.name, "clipsfarm");
  assert.equal(marketplace.plugins[0].name, "clipsfarm");
  assert.equal(marketplace.plugins[0].source, "./plugins/clipsfarm");
  assert.equal(plugin.name, "clipsfarm");
});

// Every remaining "clipswarm" must be a deliberate compatibility reference.
// A line that mentions the old name has to match one of its file's patterns.
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ANY = /./;
const ALLOWED: Record<string, RegExp[]> = {
  "src/env.ts": [ANY], // the legacy-name alias reader
  "src/core.ts": [/CLIPSWARM_/],
  "src/cli.ts": [/Legacy CLIPSWARM_\* environment names and the clipswarm command/],
  "src/viral.ts": [/\.cache", "clipswarm"/],
  "src/watch.ts": [
    /CLIPSWARM_HOME/,
    /"\.clipswarm"/,
    /~\/clipswarm\/<id>/,
    /"clipswarm", id/,
    /dev\.clipswarm\.watch/,
    /"clipswarm-watch"/,
    /existing clipswarm line/,
    /former clipswarm/,
  ],
  "README.md": [/Renamed from clipswarm/, /old `clipswarm` command/, /CLIPSWARM_/],
  "package.json": [/"clipswarm": "dist\/cli\.js"/],
};

function files(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    return e.isDirectory() ? files(rel) : [rel];
  });
}

test("no stray clipswarm references in shipped source, docs or plugin files", () => {
  const targets = [
    ...files("src"),
    ...files("plugins"),
    ...files(".claude-plugin"),
    ...files(".claude"),
    "README.md",
    "package.json",
    "server.json",
  ];
  const stray: string[] = [];
  for (const file of targets) {
    const patterns = ALLOWED[file] ?? [];
    readFileSync(path.join(ROOT, file), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/clipswarm/i.test(line) && !patterns.some((p) => p.test(line))) stray.push(`${file}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(stray, []);
});

test("allowlisted files still contain the reference they are allowlisted for", () => {
  for (const file of Object.keys(ALLOWED)) {
    assert.match(readFileSync(path.join(ROOT, file), "utf8"), /clipswarm/i, `${file} no longer mentions clipswarm; drop it from ALLOWED`);
  }
});
