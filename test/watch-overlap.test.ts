import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// A fake yt-dlp first on PATH. The first search whose web address has the word in the file "hold" waits until "go" exists.
const home = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-overlap-"));
after(() => rmSync(home, { recursive: true, force: true }));
const bin = path.join(home, "path");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "yt-dlp"),
  `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require("fs");
const a = process.argv.slice(2);
const at = (f) => ${JSON.stringify(home + path.sep)} + f;
const say = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
if (a.includes("--version")) say("2026.12.01");
else if (!a.includes("--flat-playlist")) say({ id: "aaaaaaaaaaa", title: "A Talk", duration: 600 });
else {
  const answer = () => say({ entries: [{ id: "aaaaaaaaaaa", title: "A Talk", duration: 600 }] });
  const held = !existsSync(at("waiting")) && a[a.length - 1].includes(readFileSync(at("hold"), "utf8"));
  if (!held) a[a.length - 1].includes("sp=EgJAAQ") ? say({ entries: [] }) : answer(); // only the late live search still lists it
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

const skip = process.platform === "win32" && "the fake yt-dlp is a script";
/** Starts a run whose search for `hold` waits, does `meanwhile`, then lets it finish. Returns the inbox. */
async function overlap(watch: Parameters<typeof w.addWatch>[0], hold: string, meanwhile: () => Promise<unknown>) {
  for (const f of ["waiting", "go", "state.json"]) rmSync(path.join(home, f), { force: true });
  writeFileSync(path.join(home, "hold"), hold);
  await w.addWatch(watch);
  const slow = w.runWatch(watch.id!);
  while (!existsSync(path.join(home, "waiting"))) await new Promise((r) => setTimeout(r, 20));
  await meanwhile();
  writeFileSync(path.join(home, "go"), "");
  await slow;
  return (await w.getInbox()).map((i) => [i.videoId, i.status, i.note]);
}
const talks = { id: "talks", query: "talks", everyMinutes: 60, autoClip: false };
const done = async () => {
  await w.runWatch("talks");
  assert.ok(await w.setInboxStatus("aaaaaaaaaaa", "done", "posted"));
};

test("a slow run leaves alone what a faster one found and you marked", { skip }, async () => {
  assert.deepEqual(await overlap(talks, "sp=CAI", done), [["aaaaaaaaaaa", "done", "posted"]]);
});

test("a late live search does too, although the video was live for it", { skip }, async () => {
  assert.deepEqual(await overlap({ ...talks, includeLive: true }, "sp=EgJAAQ", done), [["aaaaaaaaaaa", "done", "posted"]]);
});

/** What another run saved meanwhile. */
const saved = (changes: object) => async () => {
  const file = path.join(home, "state.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...changes }));
};

test("a video another run only looked at still gets in", { skip }, async () => {
  const inbox = await overlap(talks, "sp=CAI", saved({ seen: { talks: ["aaaaaaaaaaa"] } }));
  assert.deepEqual(inbox.map((i) => i.slice(0, 2)), [["aaaaaaaaaaa", "needs_agent"]]);
});

test("a replay takes the place of the live entry another run saved", { skip }, async () => {
  const live = { watchId: "talks", videoId: "aaaaaaaaaaa", url: "u", title: "A Talk", foundAt: "2026-12-25T00:00:00Z", status: "live" };
  const inbox = await overlap(talks, "sp=CAI", saved({ seen: { talks: ["live:aaaaaaaaaaa"] }, inbox: [live] }));
  assert.deepEqual(inbox.map((i) => i.slice(0, 2)), [["aaaaaaaaaaa", "needs_agent"]]);
});
