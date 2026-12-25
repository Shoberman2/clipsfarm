import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// A fake yt-dlp first on PATH. The first search of a watch waits until the file "go" exists.
const home = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-overlap-"));
after(() => rmSync(home, { recursive: true, force: true }));
const bin = path.join(home, "path");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "yt-dlp"),
  `#!${process.execPath}
const { existsSync, writeFileSync } = require("fs");
const a = process.argv.slice(2);
const at = (f) => ${JSON.stringify(home + path.sep)} + f;
const say = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
if (a.includes("--version")) say("2026.12.01");
else if (!a.includes("--flat-playlist")) say({ id: "aaaaaaaaaaa", title: "A Talk", duration: 600 });
else {
  const answer = () => say({ entries: [{ id: "aaaaaaaaaaa", title: "A Talk", duration: 600 }] });
  if (existsSync(at("waiting"))) answer();
  else {
    writeFileSync(at("waiting"), "");
    const t = setInterval(() => existsSync(at("go")) && (clearInterval(t), answer()), 20);
  }
}
`,
  { mode: 0o755 },
);
process.env.CLIPSFARM_HOME = home;
process.env.CLIPSFARM_NO_NOTIFY = "1";
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const w = await import("../src/watch.js");

test("a slow run leaves alone what a faster run of the same watch found", { skip: process.platform === "win32" && "the fake yt-dlp is a script" }, async () => {
  await w.addWatch({ id: "talks", query: "talks", everyMinutes: 60, autoClip: false });
  const slow = w.runWatch("talks");
  while (!existsSync(path.join(home, "waiting"))) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await w.runWatch("talks")).inbox.length, 1);
  await w.setInboxStatus("aaaaaaaaaaa", "done", "posted");
  writeFileSync(path.join(home, "go"), "");
  await slow;
  const inbox = await w.getInbox();
  assert.deepEqual(inbox.map((i) => [i.videoId, i.status, i.note]), [["aaaaaaaaaaa", "done", "posted"]]);
});
