import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  countEntries, createTasteStore, entriesFromItem, entryId, excerptFor, formatSummary, parseDescriptionFile, parseTasteFile,
  type TasteEntry, type TasteStore,
} from "../src/taste.js";
import type { InboxItem } from "../src/watch.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "clipsfarm-taste-"));
const NOW = Date.parse("2026-12-06T12:00:00Z");

function entry(i: number, over: Partial<TasteEntry> = {}): TasteEntry {
  return { id: `e${i}`, path: path.join(os.tmpdir(), `clip-${i}.mp4`), source: "watch:x", createdAt: new Date(NOW - i * 1000).toISOString(), hook: `Hook ${i}`, ...over };
}
const decided = (i: number, d: "keep" | "kill", over: Partial<TasteEntry> = {}) => entry(i, { decision: d, decidedAt: new Date(NOW - i * 1000).toISOString(), ...over });

test("excerptFor joins what is said in the clip and stops near 200 characters", () => {
  const segs = [
    { start: 0, end: 5, text: "before" },
    { start: 10, end: 15, text: "  the  first   line " },
    { start: 15, end: 20, text: "the second line" },
    { start: 40, end: 45, text: "after" },
  ];
  assert.equal(excerptFor(segs, 10, 20), "the first line the second line");
  assert.equal(excerptFor(segs, 100, 120), undefined);
  const long = [{ start: 0, end: 5, text: "word ".repeat(100) }];
  const ex = excerptFor(long, 0, 5)!;
  assert.ok(ex.length <= 201 && ex.endsWith("…"));
});

test("entriesFromItem makes one undecided entry per clip from the picks, and none for other statuses", () => {
  const item: InboxItem = {
    watchId: "ai-news", videoId: "abc", url: "https://www.youtube.com/watch?v=abc", title: "A Video", channel: "Chan", foundAt: "x", status: "clipped",
    clips: ["/c/one.mp4", "/c/two.mp4"],
    picks: [
      { path: "/c/one.mp4", start: 10, end: 47.5, hook: "First", description: "d1", score: 8, kind: "humor", why: "funny", evidence: "3 comments", excerpt: "hello there", method: "AI (Claude)" },
      { path: "/c/two.mp4", start: 100, end: 130, hook: "Second", method: "AI (Claude)" },
    ],
  };
  const out = entriesFromItem(item, "2026-12-06T00:00:00.000Z", () => false);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, entryId("/c/one.mp4"));
  assert.equal(out[0].source, "watch:ai-news");
  assert.equal(out[0].hook, "First");
  assert.equal(out[0].excerpt, "hello there");
  assert.equal(out[0].durationSec, 37.5);
  assert.equal(out[0].url, "https://www.youtube.com/watch?v=abc&t=10s");
  assert.equal(out[0].decision, undefined);
  assert.equal(out[1].score, undefined);
  assert.equal(entriesFromItem({ ...item, status: "needs_agent" }).length, 0);
  assert.equal(entriesFromItem({ ...item, watchId: "live:abc" }, "n", () => true)[0].source, "live:abc");
  assert.equal(entriesFromItem({ ...item, picks: undefined }, "n", () => true)[0].previewPath, "/c/one.jpg");
});

test("entriesFromItem for a live follow keeps the hook and length but no position in the video", () => {
  const item: InboxItem = {
    watchId: "live:abc", videoId: "abc", url: "https://www.youtube.com/@chan/live", title: "A Stream", channel: "Chan", foundAt: "x", status: "clipped",
    clips: ["/c/live-one.mp4"],
    picks: [{ path: "/c/live-one.mp4", start: 0, end: 30, hook: "I think it should concern everyone", why: 'phrase "i think" said at 04:16:22', excerpt: "so i think it should", method: "live phrase" }],
  };
  const [e] = entriesFromItem(item, "2026-12-06T00:00:00.000Z", () => false);
  assert.equal(e.source, "live:abc");
  assert.equal(e.hook, "I think it should concern everyone");
  assert.equal(e.excerpt, "so i think it should");
  assert.equal(e.durationSec, 30);
  assert.equal(e.url, "https://www.youtube.com/@chan/live", "a live clip's link carries no time");
  assert.equal(e.start, undefined);
  assert.equal(e.end, undefined);
});

test("the store saves entries once, records decisions, undoes them and tracks posted links", async () => {
  const store = createTasteStore({ home: tmp(), now: () => NOW });
  assert.equal(await store.add([entry(1), entry(2)]), 2);
  assert.equal(await store.add([entry(1), entry(3)]), 1, "an entry with a known id is not added again");
  assert.deepEqual((await store.list()).map((e) => e.id), ["e1", "e2", "e3"], "newest first");
  const kept = await store.decide("e1", "keep", "  nice one ");
  assert.equal(kept.decision, "keep");
  assert.equal(kept.note, "nice one");
  assert.equal(kept.decidedAt, new Date(NOW).toISOString());
  assert.equal((await store.decide("e1", "kill")).note, "nice one", "no note given keeps the old one");
  assert.equal((await store.decide("e1", "kill", "")).note, undefined, "an empty note clears it");
  await store.decide("e2", "keep");
  assert.deepEqual((await store.list({ decision: "undecided" })).map((e) => e.id), ["e3"]);
  assert.deepEqual((await store.list({ decision: "keep" })).map((e) => e.id), ["e2"]);
  const un = await store.undecide("e1");
  assert.equal(un.decision, undefined);
  assert.equal(un.decidedAt, undefined);
  const posted = await store.setPosted("e2", "https://youtu.be/75-H-i9ctkE");
  assert.equal(posted.postedUrl, "https://youtu.be/75-H-i9ctkE");
  await assert.rejects(store.setPosted("e2", "not a link"), /http/);
  await assert.rejects(store.setPosted("e2", "javascript:alert(1)"), /http/);
  assert.equal((await store.setPosted("e2", "")).postedUrl, undefined);
  assert.deepEqual(await store.counts(), { kept: 1, killed: 0, undecided: 2, posted: 0, withViews: 0 });
  assert.equal((await store.get("e3"))?.id, "e3");
  assert.equal(await store.get("nope"), undefined);
});

test("deciding on a clip with no entry makes one from the files next to it, and rejects unknown ones", async () => {
  const home = tmp();
  const store = createTasteStore({ home, now: () => NOW });
  const clipPath = path.join(home, "my-clip.mp4");
  writeFileSync(clipPath, "x");
  writeFileSync(path.join(home, "my-clip.jpg"), "x");
  writeFileSync(path.join(home, "my-clip.txt"), 'Great story about a tool.\n\nSource: "Big Talk" by Some Channel https://www.youtube.com/watch?v=abc123&t=42s\n');
  const e = await store.decide(clipPath, "keep", "love it");
  assert.equal(e.source, "agent");
  assert.equal(e.id, entryId(clipPath));
  assert.equal(e.previewPath, path.join(home, "my-clip.jpg"));
  assert.equal(e.description, "Great story about a tool.");
  assert.equal(e.videoTitle, "Big Talk");
  assert.equal(e.channel, "Some Channel");
  assert.equal(e.url, "https://www.youtube.com/watch?v=abc123&t=42s");
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.decide(e.id, "kill")).decision, "kill", "the id works too");
  await assert.rejects(store.decide(path.join(home, "missing.mp4"), "keep"), /No clip/);
  // A render result noted in this process fills in more.
  const other = path.join(home, "rendered.mp4");
  writeFileSync(other, "x");
  store.noteClip({ ok: true, path: other, elapsedMs: 1, videoId: "vid", videoTitle: "T", videoChannel: "C", sourceStart: 12.5, durationSec: 30, job: { url: "https://youtu.be/vid", start: 12.5, end: 42.5, title: "A hook", description: "post" } });
  const r = await store.decide(other, "keep");
  assert.equal(r.hook, "A hook");
  assert.equal(r.url, "https://www.youtube.com/watch?v=vid&t=12s");
  assert.equal(r.start, 12.5);
  assert.equal(r.end, 42.5);
});

test("parseDescriptionFile reads the post text and the source line", () => {
  assert.deepEqual(parseDescriptionFile("Hello.\n\nSource: the original video https://youtu.be/x\n"), { description: "Hello.", url: "https://youtu.be/x" });
  assert.deepEqual(parseDescriptionFile("Just text"), { description: "Just text" });
});

test("loading is tolerant: missing, broken, older and half-valid files", async () => {
  assert.deepEqual(parseTasteFile(undefined), []);
  assert.deepEqual(parseTasteFile("not json {"), []);
  assert.deepEqual(parseTasteFile('{"entries": 5}'), []);
  const older = parseTasteFile(JSON.stringify([{ path: "/a/b.mp4", decision: "keep", hook: "Old" }, { nope: 1 }, "x", { path: "/c.mp4", decision: "maybe" }]));
  assert.equal(older.length, 2);
  assert.equal(older[0].id, entryId("/a/b.mp4"));
  assert.equal(older[0].source, "agent");
  assert.equal(older[1].decision, undefined);
  const home = tmp();
  const store = createTasteStore({ home });
  assert.deepEqual(await store.list(), []);
  await writeFile(path.join(home, "taste.json"), "garbage");
  assert.deepEqual(await store.list(), []);
  await store.add([entry(1)]);
  assert.equal(JSON.parse(await readFile(path.join(home, "taste.json"), "utf8")).entries.length, 1);
  assert.equal(await readFile(path.join(home, "taste.json.corrupt"), "utf8"), "garbage", "the unreadable file is kept aside");
});

test("a second damaged taste.json does not replace the copy kept from the first", async (t) => {
  const home = tmp();
  const file = path.join(home, "taste.json");
  const store = createTasteStore({ home });
  t.mock.timers.enable({ apis: ["Date"] }); // all in one millisecond
  for (const text of ["first damaged", "second damaged", "third damaged"]) {
    writeFileSync(file, text);
    await store.add([entry(1)]);
  }
  const kept = readdirSync(home).filter((f) => f.startsWith("taste.json.corrupt")).map((f) => readFileSync(path.join(home, f), "utf8"));
  assert.deepEqual(kept.sort(), ["first damaged", "second damaged", "third damaged"]);
});

test("a taste.json with entries that can't be used is kept as it was before it is written without them", async () => {
  const home = tmp();
  const file = path.join(home, "taste.json");
  const store = createTasteStore({ home });
  const kept = () => readdirSync(home).filter((f) => f.startsWith("taste.json.corrupt"));
  const partly = JSON.stringify({ version: 1, entries: [decided(1, "keep"), { hook: "its path is gone", decision: "keep" }] });
  writeFileSync(file, partly);
  // A change that fails writes nothing, so there is nothing to keep yet.
  await assert.rejects(store.decide("no such clip", "keep"));
  assert.equal(readFileSync(file, "utf8"), partly);
  assert.deepEqual(kept(), []);
  await store.add([entry(2)]);
  assert.equal((await store.list()).length, 2);
  assert.equal(readFileSync(path.join(home, "taste.json.corrupt"), "utf8"), partly);
  // The file is whole again: no more copies.
  await store.add([entry(3)]);
  assert.equal(kept().length, 1);
  writeFileSync(file, '{"entries": 5}');
  await store.add([entry(4)]);
  assert.equal(readFileSync(path.join(home, "taste.json.corrupt-2"), "utf8"), '{"entries": 5}');
});

test("a taste.json that can't be opened is an error and keeps its decisions", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const home = tmp();
  const file = path.join(home, "taste.json");
  const store = createTasteStore({ home });
  await store.add([decided(1, "keep")]);
  const before = readFileSync(file, "utf8");
  chmodSync(file, 0o000);
  try {
    await assert.rejects(store.add([entry(2)]), /EACCES/);
    await assert.rejects(store.list(), /EACCES/);
  } finally {
    chmodSync(file, 0o600);
  }
  assert.equal(readFileSync(file, "utf8"), before);
});

test("summary is empty below 3 decisions and follows the format and limits above that", () => {
  assert.equal(formatSummary([]), "");
  assert.equal(formatSummary([decided(1, "keep"), decided(2, "kill"), entry(3)]), "");
  const text = formatSummary([
    decided(1, "keep", { kind: "humor", hook: "Funny one" }),
    decided(2, "keep", { kind: "story", hook: "A story" }),
    decided(3, "kill", { kind: "insight", hook: "Dull one", note: "too slow to start" }),
    decided(4, "kill", { kind: "quote", hook: "Meh" }),
  ]);
  assert.equal(
    text,
    'What this account keeps and kills (learn the taste; do not copy these hooks):\nKept: "Funny one" (humor); "A story" (story)\nKilled: "Dull one" (insight): too slow to start; "Meh" (quote)',
  );

  const many = [
    ...Array.from({ length: 12 }, (_, i) => decided(i + 1, "keep", { hook: `Kept ${i + 1}` })),
    ...Array.from({ length: 12 }, (_, i) => decided(i + 20, "kill", { hook: `Killed ${i + 1}` })),
  ];
  const s = formatSummary(many);
  assert.equal((s.match(/Kept \d+/g) ?? []).length, 8);
  assert.equal((s.match(/Killed \d+/g) ?? []).length, 8);
  assert.ok(s.includes('"Kept 1"') && !s.includes('"Kept 9"'), "the 8 most recent");

  const withNotes = formatSummary([...many, decided(99, "kill", { hook: "Old but noted", decidedAt: "2020-01-01T00:00:00Z", note: "why not" })]);
  assert.ok(withNotes.includes('"Old but noted"'), "entries with a note are preferred");

  const posted = Array.from({ length: 8 }, (_, i) => decided(i + 1, "keep", { hook: `P${i + 1}`, postedUrl: "https://x.test/" + i, views: (i + 1) * 1000 }));
  const ps = formatSummary(posted);
  assert.match(ps, /Posted results: "P8" 8,000 views; "P7" 7,000 views; "P6" 6,000 views; "P3" 3,000 views; "P2" 2,000 views; "P1" 1,000 views/);
  assert.ok(!ps.includes('"P4" 4,000'));

  const huge = Array.from({ length: 30 }, (_, i) => decided(i + 1, i % 2 ? "keep" : "kill", { hook: "x".repeat(200), note: "n".repeat(300), kind: "humor" }));
  assert.ok(formatSummary(huge).length <= 1500);
  assert.equal(countEntries(huge).kept, 15);
});

function fakeViews(map: Record<string, number | Error | undefined>) {
  const calls: string[] = [];
  return {
    calls,
    fetchViews: async (url: string) => {
      calls.push(url);
      const v = map[url];
      if (v instanceof Error) throw v;
      return v;
    },
  };
}

test("syncViews reads only kept, posted clips, throttles for 6 hours and keeps going past a failure", async () => {
  let now = NOW;
  const fake = fakeViews({ "https://a.test/1": 1200, "https://a.test/2": new Error("HTTP 429"), "https://a.test/3": undefined });
  const store: TasteStore = createTasteStore({ home: tmp(), now: () => now, fetchViews: fake.fetchViews });
  await store.add([entry(1), entry(2), entry(3), entry(4), entry(5)]);
  for (const i of [1, 2, 3]) {
    await store.decide(`e${i}`, "keep");
    await store.setPosted(`e${i}`, `https://a.test/${i}`);
  }
  await store.decide("e4", "kill");
  await store.setPosted("e4", "https://a.test/4");
  await store.decide("e5", "keep"); // kept but not posted

  const r1 = await store.syncViews();
  assert.deepEqual(fake.calls.sort(), ["https://a.test/1", "https://a.test/2", "https://a.test/3"]);
  assert.equal(r1.checked, 3);
  assert.deepEqual(r1.changed.map((c) => [c.id, c.from, c.to]), [["e1", undefined, 1200]]);
  assert.equal(r1.warnings.length, 2);
  assert.match(r1.warnings.join("\n"), /429/);
  assert.match(r1.warnings.join("\n"), /no view count/);
  const e1 = (await store.get("e1"))!;
  assert.equal(e1.views, 1200);
  assert.equal(e1.viewsAt, new Date(NOW).toISOString());
  assert.equal((await store.get("e2"))!.views, undefined);

  fake.calls.length = 0;
  now += 3600_000;
  const r2 = await store.syncViews();
  assert.equal(r2.checked, 0);
  assert.equal(r2.skipped, 3);
  assert.equal(fake.calls.length, 0);
  const r3 = await store.syncViews({ force: true });
  assert.equal(r3.checked, 3);
  now += 7 * 3600_000;
  fake.calls.length = 0;
  const r4 = await store.syncViews({ limit: 2 });
  assert.equal(r4.checked, 2);
  assert.equal(r4.skipped, 1);
  assert.equal(fake.calls.length, 2);
});

test("syncViews reports progress and records a changed count", async () => {
  const fake = fakeViews({ "https://a.test/1": 10 });
  const store = createTasteStore({ home: tmp(), now: () => NOW, fetchViews: fake.fetchViews });
  await store.add([entry(1)]);
  await store.decide("e1", "keep");
  await store.setPosted("e1", "https://a.test/1");
  const seen: string[] = [];
  await store.syncViews({ onProgress: (d, t) => seen.push(`${d}/${t}`) });
  assert.deepEqual(seen, ["0/1", "1/1"]);
  fake.calls.length = 0;
  const again = await store.syncViews({ force: true });
  assert.equal(again.changed.length, 0, "an unchanged count is not reported");
  assert.equal(await store.summary(), "", "summary stays empty below 3 decisions");
});

test("syncViews drops a count (or a failure stamp) when the posted link changed while it was being read", async () => {
  // e1's read succeeds and e2's fails, and both links are replaced while the old ones are being read.
  let store!: TasteStore;
  const fetchViews = async (url: string) => {
    if (url === "https://a.test/old1") {
      await store.setPosted("e1", "https://a.test/new1");
      return 999;
    }
    await store.setPosted("e2", "https://a.test/new2");
    throw new Error("HTTP 429");
  };
  store = createTasteStore({ home: tmp(), now: () => NOW, fetchViews });
  await store.add([entry(1), entry(2)]);
  for (const [id, url] of [["e1", "https://a.test/old1"], ["e2", "https://a.test/old2"]]) {
    await store.decide(id, "keep");
    await store.setPosted(id, url);
  }
  const r = await store.syncViews();
  assert.equal(r.checked, 2);
  assert.deepEqual(r.changed, []);
  assert.deepEqual(r.warnings, []);
  const [e1, e2] = [(await store.get("e1"))!, (await store.get("e2"))!];
  assert.equal(e1.postedUrl, "https://a.test/new1");
  assert.equal(e1.views, undefined, "the old link's count is not kept against the new link");
  assert.equal(e1.viewsAt, undefined);
  assert.equal(e1.viewsTriedAt, undefined);
  assert.equal(e2.postedUrl, "https://a.test/new2");
  assert.equal(e2.viewsTriedAt, undefined, "the failure stamp is dropped too, so the next sync reads the new link");
});
