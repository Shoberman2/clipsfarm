import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate state before the modules read CLIPSFARM_HOME.
process.env.CLIPSFARM_HOME = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-live-home-"));
process.env.CLIPSFARM_NO_NOTIFY = "1";
const live = await import("../src/live.js");
const watch = await import("../src/watch.js");
import type { ClipJob, ClipResult, HlsSegment, RawInfo, Word } from "../src/core.js";
import type { LiveDeps, LiveEvent, LiveWord } from "../src/live.js";

const T0 = Date.parse("2026-12-06T18:00:00.000Z");

/** Words as the rolling transcript stores them. */
function lw(texts: string[], startMs: number, stepMs = 500, firstId = 0): LiveWord[] {
  return texts.map((text, i) => ({
    id: firstId + i,
    start: startMs + i * stepMs,
    end: startMs + i * stepMs + stepMs - 50,
    text,
    norm: live.normalizeWord(text),
  }));
}

// ---------- phrases ----------

test("normalizeWord lowercases and strips punctuation and accents", () => {
  assert.equal(live.normalizeWord("Don't!"), "dont");
  assert.equal(live.normalizeWord("“Café,”"), "cafe");
  assert.equal(live.normalizeWord("—"), "");
});

test("parsePhrases splits on commas and newlines, drops empties and duplicates", () => {
  const p = live.parsePhrases(["Breaking news, let me be clear", "breaking NEWS!\n  thank you "]);
  assert.deepEqual(p.map((x) => x.words.join(" ")), ["breaking news", "let me be clear", "thank you"]);
  assert.deepEqual(live.parsePhrases(undefined), []);
  assert.deepEqual(live.parsePhrases([" , ,"]), []);
});

test("fuzzy matching: one letter off only on words of 5 or more letters", () => {
  assert.ok(live.wordMatches("goverment", "government"));
  assert.ok(live.wordMatches("senatr", "senate"));
  assert.ok(live.wordMatches("presidant", "president"));
  assert.ok(!live.wordMatches("cat", "car"), "short words must match exactly");
  assert.ok(!live.wordMatches("news", "newt"), "4-letter words must match exactly");
  assert.ok(!live.wordMatches("goverxment", "gooernment"), "two edits is too far");
  assert.ok(live.withinOneEdit("abcde", "abde"));
  assert.ok(!live.withinOneEdit("abcde", "badce"));
});

test("findPhrases: multi-word, punctuation, reported once however often it is scanned", () => {
  const words = lw(["So", "breaking", "News,", "from", "the", "capital"], T0);
  const phrases = live.parsePhrases(["breaking news"]);
  const hits = live.findPhrases(words, phrases, 0);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].startMs, T0 + 500);
  assert.equal(hits[0].startId, 1);
  assert.equal(hits[0].endId, 2);
  // Scanning again from after the phrase finds nothing; scanning from a word inside it still finds it once (last word new).
  assert.equal(live.findPhrases(words, phrases, 3).length, 0);
  assert.equal(live.findPhrases(words, phrases, 2).length, 1);
  assert.equal(live.findPhrases(words, phrases, 1).length, 1);
});

test("findPhrases: a phrase split across two passes is found when its last word arrives", () => {
  const roll = new live.RollingTranscript();
  const phrases = live.parsePhrases(["let me be clear"]);
  const first = roll.nextId;
  roll.add([{ start: T0, end: T0 + 400, text: "Let" }, { start: T0 + 500, end: T0 + 900, text: "me" }, { start: T0 + 1000, end: T0 + 1400, text: "be" }], T0 + 60_000);
  assert.equal(live.findPhrases(roll.words, phrases, first).length, 0);
  const second = roll.nextId;
  roll.add([{ start: T0 + 1500, end: T0 + 1900, text: "clear." }], T0 + 60_000);
  assert.equal(live.findPhrases(roll.words, phrases, second).length, 1);
});

test("findPhrases: words far apart in time are not one phrase", () => {
  const words = [...lw(["breaking"], T0), ...lw(["news"], T0 + 30_000, 500, 1)];
  assert.equal(live.findPhrases(words, live.parsePhrases(["breaking news"]), 0).length, 0);
});

// ---------- rolling transcript ----------

test("rolling transcript de-duplicates replayed overlap even when whisper re-times words", () => {
  const roll = new live.RollingTranscript();
  const w = (text: string, s: number) => ({ start: T0 + s, end: T0 + s + 400, text });
  roll.add([w("one", 0), w("two", 1000), w("three", 2000), w("four", 3000)], T0 + 10_000);
  // The next window replays the overlap with slightly different timings.
  const added = roll.add([w("two", 1150), w("three", 1900), w("four", 3100), w("five", 4000), w("six", 5000)], T0 + 15_000);
  assert.deepEqual(added.map((x) => x.text), ["five", "six"]);
  assert.deepEqual(roll.words.map((x) => x.text), ["one", "two", "three", "four", "five", "six"]);
  assert.deepEqual(roll.words.map((x) => x.id), [0, 1, 2, 3, 4, 5]);
});

test("rolling transcript holds back a word cut at the end of the window and repairs it next pass", () => {
  const roll = new live.RollingTranscript();
  roll.add([{ start: T0, end: T0 + 400, text: "the" }, { start: T0 + 9000, end: T0 + 9900, text: "gover" }], T0 + 10_000);
  assert.deepEqual(roll.words.map((x) => x.text), ["the"], "the cut word waits");
  roll.add([{ start: T0 + 9000, end: T0 + 10_300, text: "government" }, { start: T0 + 11_000, end: T0 + 11_400, text: "said" }], T0 + 20_000);
  assert.deepEqual(roll.words.map((x) => x.text), ["the", "government", "said"]);
  // With `final` nothing is held back.
  const r2 = new live.RollingTranscript();
  r2.add([{ start: T0, end: T0 + 9900, text: "end" }], T0 + 10_000, true);
  assert.equal(r2.words.length, 1);
});

test("rolling transcript keeps ten minutes and ids keep counting", () => {
  const roll = new live.RollingTranscript();
  for (let m = 0; m < 14; m++) roll.add([{ start: T0 + m * 60_000, end: T0 + m * 60_000 + 400, text: `w${m}` }], T0 + m * 60_000 + 30_000);
  assert.deepEqual(roll.words.map((x) => x.text), ["w3", "w4", "w5", "w6", "w7", "w8", "w9", "w10", "w11", "w12", "w13"]);
  assert.equal(roll.words[roll.words.length - 1].id, 13);
  assert.equal(roll.nextId, 14);
});

test("punctuation-only tokens are not committed", () => {
  const roll = new live.RollingTranscript();
  roll.add([{ start: T0, end: T0 + 300, text: "-" }, { start: T0 + 400, end: T0 + 700, text: "hi" }], T0 + 60_000);
  assert.deepEqual(roll.words.map((x) => x.text), ["hi"]);
});

// ---------- wall-clock mapping ----------

const seg = (seq: number, start: number, pdt?: number, dur = 5): HlsSegment => ({ seq, start, dur, url: `s${seq}`, pdt });

test("SegmentClock keeps real times and reports a wall clock", () => {
  const c = new live.SegmentClock(() => T0);
  const segs = [seg(10, 0, T0), seg(11, 5, T0 + 5000)];
  assert.equal(c.stamp(segs), segs);
  assert.equal(c.wallClock, true);
});

test("SegmentClock without pdt anchors the live edge to now and stays consistent between polls", () => {
  let now = T0;
  const c = new live.SegmentClock(() => now);
  const first = c.stamp([seg(100, 0, undefined), seg(101, 5, undefined), seg(102, 10, undefined)]);
  assert.equal(c.wallClock, false);
  assert.equal(first[2].pdt, T0 - 5000, "last segment ends at now");
  assert.equal(first[0].pdt, T0 - 15_000);
  now = T0 + 20_000;
  const second = c.stamp([seg(101, 0, undefined), seg(102, 5, undefined), seg(103, 10, undefined), seg(104, 15, undefined)]);
  assert.equal(second[0].pdt, first[1].pdt, "known segments keep their time");
  assert.equal(second[3].pdt, first[2].pdt! + 5000 + 5000);
});

test("segEnd and the stall detector", () => {
  assert.equal(live.segEnd(seg(1, 0, T0)), T0 + 5000);
  const s = new live.StallDetector(T0);
  assert.equal(s.seen(5, T0 + 5000), 0);
  assert.equal(s.seen(5, T0 + 20_000), 15_000);
  assert.equal(s.seen(5, T0 + 65_000), 60_000, "60 s without a new segment");
  assert.equal(s.seen(6, T0 + 70_000), 0, "a new segment resets it");
});

test("pickListenFormat prefers the smallest audio-only rendition, then the smallest muxed one", () => {
  const f = (o: object) => ({ format_id: "1", url: "u", protocol: "m3u8_native", ...o });
  const audio = live.pickListenFormat({
    formats: [f({ format_id: "234", url: "a234", vcodec: "none", acodec: null, tbr: 130 }), f({ format_id: "233", url: "a233", vcodec: "none", acodec: null, tbr: 50 }), f({ format_id: "94", url: "v", vcodec: "avc1", acodec: "mp4a", height: 480 })],
  } as never);
  assert.deepEqual(audio, { url: "a233", audioOnly: true });
  const muxed = live.pickListenFormat({
    formats: [f({ url: "m480", vcodec: "avc1", acodec: "mp4a", height: 480 }), f({ url: "m240", vcodec: "avc1", acodec: "mp4a", height: 240 }), f({ url: "vo", vcodec: "avc1", acodec: "none", height: 144 })],
  } as never);
  assert.deepEqual(muxed, { url: "m240", audioOnly: false });
  assert.throws(() => live.pickListenFormat({ formats: [f({ vcodec: "avc1", acodec: "none", height: 144 })] } as never), /no HLS rendition with audio/);
});

// ---------- header text ----------

test("header: the sentence the phrase is in, at most 10 words, capitalised, no trailing punctuation", () => {
  const words = lw("Good evening everyone. we begin with breaking news from the capital today, where the senate passed it. Next up".split(" "), T0);
  const at = (t: string) => words.findIndex((w) => w.text === t);
  const h = live.headerFromSentence(words, words[at("breaking")].id, words[at("news")].id);
  assert.equal(h, "Breaking news from the capital today, where the senate passed");
  const short = lw("Wow. That was breaking news!".split(" "), T0);
  assert.equal(live.headerFromSentence(short, short[3].id, short[4].id), "That was breaking news");
  // A phrase late in a long sentence stays inside the 10 words.
  const long = lw("a b c d e f g h i j k l m n o p q.".split(" "), T0);
  assert.equal(live.headerFromSentence(long, long[15].id, long[15].id), "H i j k l m n o p q");
  assert.equal(live.headerFromSentence(long, 999, 999), undefined);
});

// ---------- planning ----------

const planner = (o: Partial<{ before: number; after: number; cooldownSec: number; maxClips: number }> = {}) =>
  new live.TriggerPlanner({ before: 20, after: 10, cooldownSec: 90, maxClips: 20, ...o });
const ids = { startId: 1, endId: 2 };

test("planner: a trigger becomes before/after around the phrase and waits for the end to air", () => {
  const p = planner();
  const out = p.addPhrase("breaking news", T0 + 100_000, ids);
  assert.equal(out.kind, "added");
  const clip = (out as { clip: { startMs: number; endMs: number } }).clip;
  assert.equal(clip.startMs, T0 + 80_000);
  assert.equal(clip.endMs, T0 + 110_000);
  assert.equal(p.takeReady(T0 + 112_000).length, 0, "end has not aired plus the margin");
  assert.equal(p.takeReady(T0 + 113_000).length, 1);
  assert.equal(p.takeReady(T0 + 200_000).length, 0, "only once");
});

test("planner: cooldown is per phrase", () => {
  const p = planner();
  assert.equal(p.addPhrase("a", T0, ids).kind, "added");
  assert.equal(p.addPhrase("a", T0 + 60_000, ids).kind, "skipped");
  p.takeReady(T0 + 100_000); // cut the first clip so the second one cannot merge into it
  assert.equal(p.addPhrase("b", T0 + 300_000, ids).kind, "added");
  assert.equal(p.addPhrase("a", T0 + 80_000, ids).kind, "skipped", "still within 90 s of the first hit");
  assert.equal(p.addPhrase("a", T0 + 400_000, ids).kind, "added");
});

test("planner: overlapping triggers merge while waiting, and are skipped once cutting", () => {
  const p = planner({ cooldownSec: 0 });
  p.addPhrase("a", T0 + 100_000, ids);
  const merged = p.addPhrase("b", T0 + 108_000, ids);
  assert.equal(merged.kind, "merged");
  assert.equal(p.clips.length, 1);
  assert.equal(p.clips[0].startMs, T0 + 80_000);
  assert.equal(p.clips[0].endMs, T0 + 118_000);
  assert.equal(p.clips[0].triggers.length, 2);
  p.takeReady(T0 + 200_000);
  const late = p.addPhrase("c", T0 + 110_000, ids);
  assert.equal(late.kind, "skipped");
  assert.match((late as { reason: string }).reason, /already being cut/);
});

test("planner: merging never builds a clip longer than 120 s", () => {
  const p = planner({ cooldownSec: 0 });
  let t = T0 + 100_000;
  let skipped = 0;
  for (let i = 0; i < 12; i++, t += 9000) if (p.addPhrase(`p${i}`, t, ids).kind === "skipped") skipped++;
  assert.ok(skipped > 0);
  assert.ok(p.clips.every((c) => c.endMs - c.startMs <= 120_000));
});

test("planner: stops at maxClips", () => {
  const p = planner({ maxClips: 2, cooldownSec: 0 });
  assert.equal(p.addPhrase("a", T0 + 100_000, ids).kind, "added");
  assert.equal(p.addPhrase("a", T0 + 200_000, ids).kind, "added");
  assert.equal(p.full, true);
  const third = p.addPhrase("a", T0 + 300_000, ids);
  assert.equal(third.kind, "skipped");
  assert.match((third as { reason: string }).reason, /limit/);
});

test("planner: AI moments use their own edges and skip anything overlapping a planned clip", () => {
  const p = planner();
  assert.equal(p.addMoment({ startMs: T0 + 10_000, endMs: T0 + 50_000, hook: "Hook" }).kind, "added");
  assert.equal(p.addMoment({ startMs: T0 + 40_000, endMs: T0 + 80_000 }).kind, "skipped");
  assert.equal(p.addPhrase("x", T0 + 90_000, ids).kind, "added", "a phrase whose clip starts after the AI clip ends");
  assert.equal(p.clips[0].hook, "Hook");
});

test("planner: at the end of the stream waiting clips are cut up to the live edge", () => {
  const p = planner();
  p.addPhrase("a", T0 + 100_000, ids); // wants until +110 s
  const ready = p.takeReady(T0 + 106_000, 3000, true);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].endMs, T0 + 105_500);
  const q = planner();
  q.addPhrase("a", T0 + 100_000, { startId: 1, endId: 1 });
  q.clips[0].startMs = T0 + 104_000; // almost nothing aired of it
  assert.equal(q.takeReady(T0 + 105_000, 3000, true).length, 0);
  assert.equal(q.clips[0].state, "failed");
});

// ---------- CLI flags ----------

test("flags: repeated --when (joined by the parser) and comma lists become phrases; --for parses units", () => {
  assert.deepEqual(live.phrasesFromFlag("breaking news\nlet me be clear, thank you"), ["breaking news", "let me be clear", "thank you"]);
  assert.deepEqual(live.phrasesFromFlag(true), []);
  assert.equal(live.parseDuration("3m"), 3);
  assert.equal(live.parseDuration("90s"), 1.5);
  assert.equal(live.parseDuration("2h"), 120);
  assert.equal(live.parseDuration("45"), 45);
  assert.throws(() => live.parseDuration("soon"), /Invalid duration/);
  const o = live.followOptionsFromFlags(["https://youtu.be/x"], { when: "a\nb, c", ai: true, for: "3m", before: "15", plain: true, title: "Hi" }, "/tmp/out");
  assert.deepEqual(o.phrases, ["a", "b", "c"]);
  assert.equal(o.ai, true);
  assert.equal(o.minutes, 3);
  assert.equal(o.before, 15);
  assert.equal(o.style, "plain");
  assert.equal(o.title, "Hi");
  assert.equal(o.outDir, "/tmp/out");
  assert.throws(() => live.followOptionsFromFlags([], {}, "/tmp"), /usage/);
  assert.throws(() => live.followOptionsFromFlags(["u"], { before: "x" }, "/tmp"), /--before must be a number/);
});

// ---------- a whole follow, every dependency faked ----------

interface Said {
  at: number;
  words: string[];
}

/**
 * A fake world: a stream that started at T0, a clock that only moves when the
 * follow sleeps, and a script of what is said and when.
 */
function world(o: { startNow: number; lagMs?: number; endsAt?: number; speech: Said[]; filler?: boolean; pdt?: boolean; stall?: { from: number; to: number } }) {
  const lag = o.lagMs ?? 6000;
  let now = o.startNow;
  const jobs: { job: ClipJob; at: number; edge: number }[] = [];
  const recorded: { clip: string; note: string; watchId: string; videoId: string }[] = [];
  const words: { start: number; end: number; text: string }[] = [];
  for (const s of o.speech) s.words.forEach((text, i) => words.push({ start: s.at + i * 400, end: s.at + i * 400 + 350, text }));
  if (o.filler) for (let t = T0; t < T0 + 20 * 60_000; t += 1000) if (!words.some((w) => Math.abs(w.start - t) < 400)) words.push({ start: t, end: t + 300, text: "blah" });
  const edgeAt = (t: number) => {
    // A stall: the playlist stays where it was when it began, then moves on again.
    const at = o.stall && t >= o.stall.from && t < o.stall.to ? o.stall.from : t;
    const limit = Math.min(at - lag, o.endsAt ?? Infinity);
    return T0 + Math.floor((limit - T0) / 5000) * 5000;
  };
  const playlist = (t: number): HlsSegment[] => {
    const edge = edgeAt(t);
    const last = (edge - T0) / 5000;
    const firstIdx = Math.max(0, last - 120);
    const out: HlsSegment[] = [];
    for (let idx = firstIdx; idx < last; idx++) out.push({ seq: 1000 + idx, start: (idx - firstIdx) * 5, dur: 5, url: `seg${idx}`, pdt: o.pdt === false ? undefined : T0 + idx * 5000 });
    return out;
  };
  const info = {
    id: "abc123",
    title: "Test Stream",
    channel: "Test Channel",
    duration: null,
    is_live: true,
    live_status: "is_live",
    formats: [{ format_id: "233", url: "http://fake/audio.m3u8", protocol: "m3u8_native", vcodec: "none", acodec: null, tbr: 50 }],
  } as unknown as RawInfo;
  const events: LiveEvent[] = [];
  const adopted: RawInfo[] = [];
  const infoNow = () => (o.endsAt !== undefined && now - lag > o.endsAt + 20_000 ? ({ ...info, is_live: false, live_status: "was_live" } as RawInfo) : info);
  const deps: Partial<LiveDeps> = {
    getInfo: async () => infoNow(),
    peekInfo: async () => infoNow(),
    adoptInfo: (_url, i) => void adopted.push(i),
    fetchPlaylist: async () => {
      const p = playlist(now);
      if (!p.length) throw new Error("Live playlist is empty.");
      return p;
    },
    transcribe: async (segs) => {
      const base = (segs[0].pdt ?? now - lag - segs.length * 5000) as number;
      const end = base + segs.reduce((n, s) => n + s.dur * 1000, 0);
      return words.filter((w) => w.start >= base && w.end <= end).map((w): Word => ({ start: (w.start - base) / 1000, end: (w.end - base) / 1000, text: w.text }));
    },
    hasClaude: async () => true,
    cutClip: async (job) => {
      jobs.push({ job, at: now, edge: edgeAt(now) });
      return { ok: true, job, path: `/clips/clip${jobs.length}.mp4`, elapsedMs: 5 };
    },
    record: async (c) => {
      recorded.push({ clip: c.clip, note: c.note, watchId: c.watchId, videoId: c.videoId });
      await watch.addInboxClip({ watchId: c.watchId, videoId: c.videoId, url: c.url, title: c.title, channel: c.channel, foundAt: new Date(now).toISOString() }, c.clip, c.note);
    },
    now: () => now,
    sleep: async (ms, signal) => {
      // Let real I/O (the inbox file) make progress between fake polls. Like a real sleep, one that is aborted first does not run its time out.
      await new Promise((r) => setTimeout(r, 3));
      if (!signal?.aborted) now += ms;
    },
    whisperReady: () => true,
  };
  return { deps, jobs, recorded, events, info, adopted, clock: () => now };
}

test("a whole follow: phrase heard, clip waits for its end to air, inbox item recorded, cooldown respected", async () => {
  const said = T0 + 150_000;
  const w = world({
    startNow: T0 + 130_000,
    speech: [
      { at: said - 3000, words: ["Good", "evening", "everyone."] },
      { at: said, words: ["Breaking", "news", "from", "the", "capital", "today,", "the", "senate", "passed", "it."] },
      // 40 s later: within the 90 s cooldown, must not trigger again.
      { at: said + 40_000, words: ["More", "breaking", "news", "now."] },
      // 5 minutes later: a second clip.
      { at: said + 300_000, words: ["Breaking", "news", "again."] },
    ],
  });
  const events: LiveEvent[] = [];
  const h = await live.followLive({ url: "https://youtu.be/abc123", phrases: ["breaking news"], minutes: 8, outDir: "/clips", deps: w.deps, onEvent: (e) => events.push(e) });
  assert.equal(h.id, "live-abc123");
  await h.done;

  assert.equal(w.jobs.length, 2, JSON.stringify(events.map((e) => e.message)));
  const [a, b] = w.jobs;
  assert.equal(a.job.start, new Date(said - 20_000).toISOString());
  assert.equal(a.job.end, new Date(said + 10_000).toISOString());
  assert.equal(a.job.style, "viral");
  assert.equal(a.job.title, "Breaking news from the capital today, the senate passed it");
  assert.equal(a.job.url, "https://youtu.be/abc123");
  assert.ok(a.edge >= said + 10_000 + 3000, "cut only after the end had aired plus the margin");
  assert.equal(b.job.start, new Date(said + 300_000 - 20_000).toISOString());
  assert.equal(b.job.title, "Breaking news again");

  const st = h.status();
  assert.equal(st.state, "stopped");
  assert.equal(st.reason, "time is up");
  assert.equal(st.triggers, 2);
  assert.deepEqual(st.clips, ["/clips/clip1.mp4", "/clips/clip2.mp4"]);
  assert.equal(st.pending, 0);
  assert.equal(st.wallClock, true);
  assert.ok(st.heardSec > 400);
  assert.ok(!events.some((e) => e.type === "skipped"), "cooldown skips are silent");
  assert.ok(events.some((e) => e.type === "heard"));
  const clipEvent = events.find((e) => e.type === "clip") as Extract<LiveEvent, { type: "clip" }>;
  assert.ok(clipEvent.delaySec >= 13 && clipEvent.delaySec < 60, `delay ${clipEvent.delaySec}`);

  // The inbox item: one per stream, with every clip and a note per clip.
  const inbox = await watch.getInbox({ watchId: "live:abc123" });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].status, "clipped");
  assert.equal(inbox[0].videoId, "abc123");
  assert.equal(inbox[0].title, "Test Stream");
  assert.deepEqual(inbox[0].clips, ["/clips/clip1.mp4", "/clips/clip2.mp4"]);
  assert.match(inbox[0].note!, /phrase "breaking news" said at/);
  assert.equal(inbox[0].note!.split("\n").length, 2);
});

test("a follow stops by itself when the stream ends, cutting a clip whose end never aired up to the edge", async () => {
  const endsAt = T0 + 200_000;
  const w = world({ startNow: T0 + 150_000, endsAt, speech: [{ at: endsAt - 12_000, words: ["Thank", "you", "all", "for", "watching."] }] });
  const h = await live.followLive({ url: "u", phrases: ["thank you"], minutes: 30, outDir: "/clips", deps: w.deps });
  await h.done;
  assert.equal(h.status().reason, "the stream ended");
  assert.equal(w.jobs.length, 1);
  const end = Date.parse(w.jobs[0].job.end as string);
  assert.ok(end <= endsAt, "clamped to what aired");
  assert.ok(end > endsAt - 3000);
});

/** A cutter that, like the real one, refuses wall-clock times once the cached metadata says the stream is finished. */
function strictAfterEnd(w: ReturnType<typeof world>) {
  let over = false;
  const getInfo: LiveDeps["getInfo"] = async (u, fresh) => {
    const i = await w.deps.getInfo!(u, fresh);
    if (!i.is_live && fresh) over = true; // a fresh read replaces the cache
    return i;
  };
  const adoptInfo: LiveDeps["adoptInfo"] = (u, i) => {
    if (!i.is_live) over = true;
    w.deps.adoptInfo!(u, i);
  };
  const cutClip: LiveDeps["cutClip"] = async (job, dir) =>
    over ? { ok: false, job, error: '"now" and ISO timestamps only apply to live streams; use offsets like "1:23".', elapsedMs: 1 } : w.deps.cutClip!(job, dir);
  return { getInfo, adoptInfo, cutClip };
}

test("a phrase just before the stream stops is cut before the end check, shortened with a warning", async () => {
  const endsAt = T0 + 200_000;
  const w = world({ startNow: T0 + 150_000, endsAt, speech: [{ at: endsAt - 6000, words: ["Thank", "you", "all."] }] });
  const h = await live.followLive({ url: "u", phrases: ["thank you"], minutes: 30, outDir: "/clips", deps: { ...w.deps, ...strictAfterEnd(w) } });
  await h.done;
  assert.equal(h.status().reason, "the stream ended");
  assert.equal(w.jobs.length, 1, "the sign-off became a clip");
  assert.ok(Date.parse(w.jobs[0].job.end as string) <= endsAt, "clamped to what aired");
  assert.equal(h.status().clips.length, 1);
  assert.equal(h.status().failed, 0);
  assert.ok(h.status().warnings.some((x) => /shortened/.test(x)), h.status().warnings.join(" | "));
});

test("a clip that cannot be cut because the stream is over fails loudly and is counted", async () => {
  const endsAt = T0 + 200_000;
  const w = world({ startNow: T0 + 150_000, endsAt, speech: [{ at: endsAt - 12_000, words: ["Thank", "you", "all", "for", "watching."] }] });
  const events: LiveEvent[] = [];
  const h = await live.followLive({
    url: "u",
    phrases: ["thank you"],
    minutes: 30,
    outDir: "/clips",
    onEvent: (e) => events.push(e),
    deps: {
      ...w.deps,
      // Once the stream is over its segments are gone and the cutter cannot read them any more.
      cutClip: async (job) => ({ ok: false, job, error: "HTTP 403", elapsedMs: 1 }),
      // Once the stream is over its playlist answers 403, and the follow asks YouTube again.
      fetchPlaylist: async (url) => {
        if (w.clock() - 6000 > endsAt + 10_000) throw new Error("HTTP 403");
        return w.deps.fetchPlaylist!(url);
      },
    },
  });
  await h.done;
  assert.equal(h.status().reason, "the stream ended");
  const failed = events.filter((e) => e.type === "clip_failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].message, /stream ended before the clip could be cut/);
  assert.ok(h.status().warnings.some((x) => /stream ended before the clip could be cut/.test(x)));
  assert.equal(h.status().failed, 1);
  assert.equal(h.status().clips.length, 0);
});

test("a stalled playlist is the end of the stream after 60 s", async () => {
  const w = world({ startNow: T0 + 150_000, endsAt: T0 + 100_000, lagMs: 6000, speech: [] });
  const h = await live.followLive({ url: "u", phrases: ["x"], minutes: 30, outDir: "/clips", deps: { ...w.deps, getInfo: async () => w.info, peekInfo: async () => w.info } });
  await h.done;
  assert.equal(h.status().reason, "the stream ended");
  assert.ok(w.clock() - (T0 + 150_000) <= 200_000, "gave up soon, not at the 30 minute limit");
});

test("a follow without wall-clock times cuts with offsets from the live edge and says so", async () => {
  const said = T0 + 150_000;
  const w = world({ startNow: T0 + 130_000, pdt: false, speech: [{ at: said, words: ["Breaking", "news", "tonight."] }] });
  const h = await live.followLive({ url: "u", phrases: ["breaking news"], minutes: 4, outDir: "/clips", deps: w.deps });
  await h.done;
  assert.equal(h.status().wallClock, false);
  assert.equal(w.jobs.length, 1);
  const { start, end } = w.jobs[0].job;
  assert.equal(typeof start, "number");
  assert.ok((start as number) < -20 && (start as number) > -80, `start ${start}`);
  assert.ok(end === "now" || (typeof end === "number" && end < 0));
});

test("stop() lets a triggered clip finish first", async () => {
  const said = T0 + 150_000;
  const w = world({ startNow: T0 + 130_000, speech: [{ at: said, words: ["Breaking", "news", "tonight."] }] });
  const events: LiveEvent[] = [];
  let h!: Awaited<ReturnType<typeof live.followLive>>;
  h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    minutes: 60,
    outDir: "/clips",
    deps: w.deps,
    onEvent: (e) => {
      events.push(e);
      if (e.type === "trigger") void h.stop();
    },
  });
  await h.done;
  assert.equal(h.status().reason, "stopped");
  assert.equal(w.jobs.length, 1, "the clip already triggered was still cut");
  assert.ok(w.jobs[0].edge >= Date.parse(w.jobs[0].job.end as string) + 3000);
});

test("AI spotting: a picked moment becomes a clip with its own edges, hook and description", async () => {
  const w = world({ startNow: T0 + 130_000, filler: true, speech: [] });
  let asked = 0;
  const events: LiveEvent[] = [];
  const h = await live.followLive({
    url: "u",
    ai: true,
    minutes: 6,
    outDir: "/clips",
    aiEverySec: 120,
    onEvent: (e) => events.push(e),
    deps: {
      ...w.deps,
      pickAI: async (_title, segs, duration, count, clipSec) => {
        asked++;
        assert.ok(segs.length > 0 && segs[0].start >= 0 && segs[segs.length - 1].end <= duration + 1, "times are seconds since the follow started");
        assert.equal(count, 2);
        assert.equal(clipSec, 30);
        // The same moment twice (windows overlap): the second one must not make a second clip.
        const m = { start: 40, end: 75, hook: "The wildest hook", description: "A description", score: 9 };
        return { moments: [m], candidates: [m] };
      },
    },
  });
  await h.done;
  assert.ok(asked >= 2, `asked ${asked}`);
  assert.ok(events.some((e) => e.type === "ai" && /1 strong moment/.test(e.message)));
  assert.equal(w.jobs.length, 1);
  const { job } = w.jobs[0];
  assert.equal(job.title, "The wildest hook");
  assert.equal(job.description, "A description");
  const dur = Date.parse(job.end as string) - Date.parse(job.start as string);
  assert.equal(dur, 35_000);
  const inbox = await watch.getInbox({ watchId: "live:abc123" });
  assert.match(inbox[inbox.length - 1].note!, /AI pick/);
});

test("--title overrides the header; style plain makes a vertical plain clip", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [{ at: T0 + 150_000, words: ["Breaking", "news", "tonight."] }] });
  const h = await live.followLive({ url: "u", phrases: ["breaking news"], title: "Fixed", style: "plain", minutes: 4, outDir: "/clips", deps: w.deps });
  await h.done;
  assert.equal(w.jobs[0].job.title, "Fixed");
  assert.equal(w.jobs[0].job.style, "plain");
  assert.equal(w.jobs[0].job.vertical, true);
});

test("a cut that fails with 'end is in the future' is retried", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [{ at: T0 + 150_000, words: ["Breaking", "news", "tonight."] }] });
  let calls = 0;
  const h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    minutes: 4,
    outDir: "/clips",
    deps: {
      ...w.deps,
      cutClip: async (job) => {
        calls++;
        return calls < 3 ? { ok: false, job, error: "end is in the future. Wait until it has aired, then retry.", elapsedMs: 1 } : { ok: true, job, path: "/clips/ok.mp4", elapsedMs: 1 };
      },
    },
  });
  await h.done;
  assert.equal(calls, 3);
  assert.deepEqual(h.status().clips, ["/clips/ok.mp4"]);
});

test("a failed clip becomes a warning, not a crash", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [{ at: T0 + 150_000, words: ["Breaking", "news", "tonight."] }] });
  const h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    minutes: 4,
    outDir: "/clips",
    deps: { ...w.deps, cutClip: async (job) => ({ ok: false, job, error: "boom", elapsedMs: 1 }) },
  });
  await h.done;
  assert.equal(h.status().clips.length, 0);
  assert.ok(h.status().warnings.some((x) => /boom/.test(x)));
});

test("start-up checks: needs a phrase or ai, whisper, a live stream; one follow per stream", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [] });
  await assert.rejects(live.followLive({ url: "u", deps: w.deps }), /at least one phrase/);
  await assert.rejects(live.followLive({ url: "u", phrases: ["x"], deps: { ...w.deps, whisperReady: () => false } }), /clipsfarm setup/);
  await assert.rejects(live.followLive({ url: "u", phrases: ["x"], deps: { ...w.deps, getInfo: async () => ({ ...w.info, is_live: false, live_status: "not_live" }) as RawInfo } }), /isn't live/);
  await assert.rejects(live.followLive({ url: "u", phrases: ["x"], minutes: 1000, deps: w.deps }), /minutes must be/);
  await assert.rejects(live.followLive({ url: "u", ai: true, deps: { ...w.deps, hasClaude: async () => false } }), /Claude Code CLI/);
  const h = await live.followLive({ url: "u", phrases: ["x"], ai: true, minutes: 1, deps: { ...w.deps, hasClaude: async () => false } });
  assert.ok(h.status().warnings.some((x) => /AI spotting is off/.test(x)), "says once that the CLI is missing and carries on");
  await assert.rejects(live.followLive({ url: "u", phrases: ["y"], deps: w.deps }), /Already following/);
  await h.stop();
  assert.equal(h.status().state, "stopped");
  assert.equal(live.listFollows().find((f) => f.id === h.id)?.state, "stopped");
});

test("two starts for the same stream at the same moment: one wins, the other is told it is already followed", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [] });
  (w.info as { id: string }).id = "dup-race";
  const slowClaude = async () => {
    await new Promise((r) => setTimeout(r, 10));
    return true;
  };
  const start = () => live.followLive({ url: "u", phrases: ["x"], ai: true, minutes: 1, outDir: "/clips", deps: { ...w.deps, hasClaude: slowClaude } });
  const [a, b] = await Promise.allSettled([start(), start()]);
  const won = [a, b].filter((r) => r.status === "fulfilled");
  const lost = [a, b].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.match(String(lost[0].reason), /Already following/);
  assert.equal(live.listFollows().filter((f) => f.videoId === "dup-race" && f.state !== "stopped").length, 1);
  await (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof live.followLive>>>).value.stop();
  // A failed start-up gives its reservation back.
  await assert.rejects(live.followLive({ url: "u", ai: true, deps: { ...w.deps, hasClaude: async () => false } }), /Claude Code CLI/);
  const again = await live.followLive({ url: "u", phrases: ["x"], minutes: 1, outDir: "/clips", deps: w.deps });
  await again.stop();
});

test("stop() waits for an AI look that is still running, and nothing it returns plans a clip", async () => {
  const w = world({ startNow: T0 + 130_000, filler: true, speech: [] });
  (w.info as { id: string }).id = "slow-ai";
  let settled = false;
  let stopCalled = false;
  let stopped: Promise<void> | undefined;
  const events: LiveEvent[] = [];
  let h!: Awaited<ReturnType<typeof live.followLive>>;
  h = await live.followLive({
    url: "u",
    ai: true,
    minutes: 30,
    outDir: "/clips",
    aiEverySec: 120,
    onEvent: (e) => events.push(e),
    deps: {
      ...w.deps,
      pickAI: async () => {
        stopCalled = true;
        stopped = h.stop();
        await new Promise((r) => setTimeout(r, 40));
        settled = true;
        const m = { start: 40, end: 75, hook: "Late", description: "d", score: 9 };
        return { moments: [m], candidates: [m] };
      },
    },
  });
  await h.done;
  await stopped;
  assert.ok(stopCalled, "the picker was asked");
  assert.equal(settled, true, "stop() returned only after the picker call settled");
  assert.equal(w.jobs.length, 0, "a pick that arrives while stopping makes no clip");
  assert.ok(!events.some((e) => e.type === "ai" || e.type === "trigger"));
  assert.equal(h.status().state, "stopped");
});

test("a stall that ends on its own keeps a waiting clip whole and says nothing about the stream stopping", async () => {
  // The playlist is frozen for 40 s (more than the 30 s check) while YouTube still says live, then moves on.
  const w = world({ startNow: T0 + 130_000, stall: { from: T0 + 160_000, to: T0 + 200_000 }, speech: [{ at: T0 + 144_000, words: ["Breaking", "news", "tonight."] }] });
  (w.info as { id: string }).id = "stall-resume";
  const events: LiveEvent[] = [];
  const h = await live.followLive({ url: "u", phrases: ["breaking news"], minutes: 8, outDir: "/clips", deps: w.deps, onEvent: (e) => events.push(e) });
  await h.done;
  assert.equal(h.status().reason, "time is up");
  assert.equal(w.jobs.length, 1);
  assert.equal(w.jobs[0].job.end, new Date(T0 + 144_000 + 10_000).toISOString(), "the planned end was kept");
  assert.ok(Date.parse(w.jobs[0].job.end as string) + 3000 <= w.jobs[0].edge, "cut once its end had aired");
  assert.deepEqual(h.status().warnings, []);
  assert.ok(!events.some((e) => /stopped|shortened/.test(e.message)), events.map((e) => e.message).join(" | "));
  assert.ok(w.adopted.length > 0 && w.adopted.every((i) => i.is_live), "fresh metadata that says live is adopted");
});

test("a stream that really ended cuts the waiting clip shortened, without ever adopting not-live metadata", async () => {
  const endsAt = T0 + 200_000;
  const w = world({ startNow: T0 + 150_000, endsAt, speech: [{ at: endsAt - 6000, words: ["Thank", "you", "all."] }] });
  (w.info as { id: string }).id = "really-over";
  const h = await live.followLive({ url: "u", phrases: ["thank you"], minutes: 30, outDir: "/clips", deps: { ...w.deps, ...strictAfterEnd(w) } });
  await h.done;
  assert.equal(h.status().reason, "the stream ended");
  assert.equal(w.jobs.length, 1);
  assert.ok(Date.parse(w.jobs[0].job.end as string) <= endsAt);
  assert.ok(h.status().warnings.some((x) => /shortened/.test(x) && /stream stopped/.test(x)), h.status().warnings.join(" | "));
  assert.ok(w.adopted.length > 0 && w.adopted.every((i) => i.is_live), "the cache is never given not-live metadata");
});

test("a stall that reaches the 60 s limit ends the follow and cuts what is waiting, even when YouTube still says live", async () => {
  const endsAt = T0 + 200_000;
  const w = world({ startNow: T0 + 150_000, endsAt, speech: [{ at: endsAt - 6000, words: ["Thank", "you", "all."] }] });
  (w.info as { id: string }).id = "stall-limit";
  const h = await live.followLive({ url: "u", phrases: ["thank you"], minutes: 30, outDir: "/clips", deps: { ...w.deps, peekInfo: async () => w.info } });
  await h.done;
  assert.equal(h.status().reason, "the stream ended");
  assert.equal(w.jobs.length, 1);
  assert.ok(Date.parse(w.jobs[0].job.end as string) <= endsAt);
  assert.ok(h.status().warnings.some((x) => /shortened/.test(x)), h.status().warnings.join(" | "));
  assert.equal(h.status().failed, 0);
});

for (const kind of ["rejects", "returns late"] as const) {
  test(`stop() cancels a running AI look (${kind}) at once; it is no failure and plans nothing`, async () => {
    const w = world({ startNow: T0 + 130_000, filler: true, speech: [] });
    (w.info as { id: string }).id = `abort-ai-${kind.replace(" ", "-")}`;
    let signal: AbortSignal | undefined;
    let stopAt = 0;
    let stopped: Promise<void> | undefined;
    const events: LiveEvent[] = [];
    let h!: Awaited<ReturnType<typeof live.followLive>>;
    h = await live.followLive({
      url: "u",
      ai: true,
      minutes: 30,
      outDir: "/clips",
      aiEverySec: 120,
      onEvent: (e) => events.push(e),
      deps: {
        ...w.deps,
        pickAI: async (_t, _s, _d, _c, _n, sig) => {
          signal = sig;
          stopAt = w.clock();
          stopped = h.stop();
          // Never finishes by itself: only the abort ends it.
          await new Promise<void>((resolve) => sig!.addEventListener("abort", () => setTimeout(resolve, 5)));
          if (kind === "rejects") throw new Error("claude was cancelled");
          const m = { start: 40, end: 75, hook: "Late", description: "d", score: 9 };
          return { moments: [m], candidates: [m] };
        },
      },
    });
    await h.done;
    await stopped;
    assert.ok(signal, "the picker got a signal");
    assert.equal(signal!.aborted, true);
    assert.ok(w.clock() - stopAt < 30_000, `stop took ${(w.clock() - stopAt) / 1000}s of fake time, not the 90 s wait`);
    assert.equal(w.jobs.length, 0, "nothing the picker returned late planned a clip");
    assert.deepEqual(h.status().warnings, [], "a cancelled look is not an AI failure");
    assert.ok(!events.some((e) => e.type === "ai" || e.type === "trigger"));
    assert.equal(h.status().state, "stopped");
  });
}

test("a cut that never finishes does not hold stop() for more than 5 minutes", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [{ at: T0 + 150_000, words: ["Breaking", "news", "tonight."] }] });
  (w.info as { id: string }).id = "hung-cut";
  const h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    minutes: 4,
    outDir: "/clips",
    deps: { ...w.deps, cutClip: () => new Promise<ClipResult>(() => {}) },
  });
  await h.done;
  assert.equal(h.status().state, "stopped");
  assert.equal(h.status().reason, "time is up");
  assert.ok(h.status().warnings.some((x) => /1 clip was still being cut when the follow stopped; they may still finish\./.test(x)), h.status().warnings.join(" | "));
  assert.ok(w.clock() - (T0 + 130_000 + 240_000) >= 295_000 && w.clock() - (T0 + 130_000 + 240_000) < 330_000, `waited ${(w.clock() - (T0 + 370_000)) / 1000}s`);
});

test("at the end of a stream without wall-clock times the offsets do not depend on how long the metadata lookup took", async () => {
  const offsets: { start: unknown; end: unknown }[] = [];
  for (const lookupMs of [0, 12_000]) {
    const endsAt = T0 + 200_000;
    const w = world({ startNow: T0 + 150_000, endsAt, pdt: false, speech: [{ at: endsAt - 2000, words: ["Thank", "you", "all."] }] });
    (w.info as { id: string }).id = `no-pdt-end-${lookupMs}`;
    // The lookup that finds the stream over takes lookupMs of (fake) time; the stream's edge did not move meanwhile.
    const peekInfo = async () => {
      if (lookupMs) await w.deps.sleep!(lookupMs);
      return w.info;
    };
    const h = await live.followLive({ url: "u", phrases: ["thank you"], minutes: 30, outDir: "/clips", deps: { ...w.deps, peekInfo } });
    await h.done;
    assert.equal(h.status().reason, "the stream ended");
    assert.equal(w.jobs.length, 1);
    offsets.push({ start: w.jobs[0].job.start, end: w.jobs[0].job.end });
  }
  assert.equal(typeof offsets[0].start, "number");
  assert.deepEqual(offsets[1], offsets[0]);
});

test("stop() during a playlist read that never settles returns, within the drain and cut limits", async () => {
  const said = T0 + 150_000;
  const w = world({ startNow: T0 + 130_000, speech: [{ at: said, words: ["Breaking", "news", "tonight."] }] });
  (w.info as { id: string }).id = "hung-read-stop";
  let hangs = 0;
  let triggered = false;
  let stopped: Promise<void> | undefined;
  let stopAt = 0;
  let h!: Awaited<ReturnType<typeof live.followLive>>;
  h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    minutes: 60,
    outDir: "/clips",
    onEvent: (e) => void (triggered ||= e.type === "trigger"),
    deps: {
      ...w.deps,
      // Once the phrase has been heard (its end has not aired yet), the playlist read hangs for good, and stop() is asked for.
      fetchPlaylist: async (url) => {
        if (!triggered) return w.deps.fetchPlaylist!(url);
        hangs++;
        if (!stopped) {
          stopAt = w.clock();
          stopped = h.stop();
        }
        return new Promise<HlsSegment[]>(() => {});
      },
    },
  });
  const guard = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the follow never stopped")), 5000).unref());
  await Promise.race([h.done, guard]);
  await stopped;
  assert.ok(hangs >= 1);
  assert.equal(h.status().state, "stopped");
  assert.equal(h.status().reason, "stopped");
  assert.ok(w.clock() - stopAt <= 90_000 + 30_000 + 5 * 60_000, `took ${(w.clock() - stopAt) / 1000}s of fake time`);
  assert.equal(w.jobs.length, 1, "the clip that was waiting is cut when the drain time runs out");
});

for (const what of ["fetchPlaylist", "transcribe"] as const) {
  test(`a ${what} that stalls once is cut off after its time limit, retried, and the follow carries on`, async () => {
    // The phrase comes after the stalled pass, so the follow has to read on to hear it.
    const said = T0 + 400_000;
    const w = world({ startNow: T0 + 130_000, speech: [{ at: said, words: ["Breaking", "news", "tonight."] }] });
    (w.info as { id: string }).id = `stall-once-${what}`;
    let calls = 0;
    let stalledAt = 0;
    const real = w.deps[what]! as (...a: unknown[]) => Promise<unknown>;
    const h = await live.followLive({
      url: "u",
      phrases: ["breaking news"],
      minutes: 12,
      outDir: "/clips",
      deps: {
        ...w.deps,
        [what]: async (...a: unknown[]) => {
          if (++calls === 3) {
            stalledAt = w.clock();
            return new Promise(() => {});
          }
          return real(...a);
        },
      },
    });
    await h.done;
    assert.ok(calls > 3, "it read again after the stall");
    assert.ok(stalledAt > 0);
    const st = h.status();
    assert.equal(st.reason, "time is up");
    assert.equal(w.jobs.length, 1, st.warnings.join(" | "));
    assert.equal(st.failed, 0);
    assert.equal(st.warnings.filter((x) => /Trouble reading the stream \(will retry\): .* timed out after \d+ s/.test(x)).length, 1, st.warnings.join(" | "));
  });
}

test("the wait for a stuck cut is one budget per follow: 5 minutes, one warning", async () => {
  const endsAt = T0 + 200_000;
  const w = world({ startNow: T0 + 150_000, endsAt, speech: [{ at: endsAt - 6000, words: ["Thank", "you", "all."] }] });
  (w.info as { id: string }).id = "stuck-cut-once";
  let cutAt = 0;
  const h = await live.followLive({
    url: "u",
    phrases: ["thank you"],
    minutes: 30,
    outDir: "/clips",
    deps: {
      ...w.deps,
      peekInfo: async () => w.info,
      cutClip: () => {
        cutAt ||= w.clock();
        return new Promise<ClipResult>(() => {});
      },
    },
  });
  await h.done;
  assert.equal(h.status().reason, "the stream ended");
  assert.ok(cutAt > 0);
  const waited = w.clock() - cutAt;
  assert.ok(waited >= 295_000 && waited < 330_000, `waited ${waited / 1000}s after the cut began`);
  assert.equal(h.status().warnings.filter((x) => /still being cut/.test(x)).length, 1, h.status().warnings.join(" | "));
});

test("a start that fails after the reservation gives the id back", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [] });
  (w.info as { id: string }).id = "leaky-start";
  let calls = 0;
  await assert.rejects(
    live.followLive({
      url: "u",
      phrases: ["x"],
      outDir: "/clips",
      deps: {
        ...w.deps,
        now: () => {
          if (calls++ === 0) throw new Error("clock broke");
          return w.clock();
        },
      },
    }),
    /clock broke/,
  );
  const again = await live.followLive({ url: "u", phrases: ["x"], minutes: 1, outDir: "/clips", deps: w.deps });
  assert.equal(again.id, "live-leaky-start");
  await again.stop();
});

test("transcribeLiveWindow and formatLiveLines give offsets back from the live edge", async () => {
  const w = world({ startNow: T0 + 400_000, speech: [{ at: T0 + 380_000, words: ["Hello", "there."] }, { at: T0 + 340_000, words: ["Earlier", "line", "here."] }] });
  const r = await live.transcribeLiveWindow("u", 90, w.deps as LiveDeps);
  assert.equal(r.audioOnly, true);
  assert.equal(r.wallClock, true);
  assert.ok(r.seconds >= 90);
  const lines = live.formatLiveLines(r).split("\n");
  assert.match(lines[0], /^Live edge \(2026-12-06T18:06:30/);
  assert.ok(lines.some((l) => /^\[-0:50\] Earlier line here\.$/.test(l)), lines.join("|"));
  assert.ok(lines.some((l) => /^\[-0:10\] Hello there\.$/.test(l)), lines.join("|"));
  await assert.rejects(live.transcribeLiveWindow("u", 60, { ...(w.deps as LiveDeps), whisperReady: () => false }), /clipsfarm setup/);
});

test("addInboxClip accumulates clips on one item and moves it to the newest end", async () => {
  await watch.addInboxClip({ watchId: "live:zzz", videoId: "zzz", url: "u", title: "T", foundAt: "2026-12-06T00:00:00Z" }, "/a.mp4", "first");
  await watch.addInboxClip({ watchId: "live:other", videoId: "other", url: "u", title: "O", foundAt: "2026-12-06T00:00:00Z" }, "/o.mp4", "x");
  await watch.addInboxClip({ watchId: "live:zzz", videoId: "zzz", url: "u", title: "T", foundAt: "2026-12-06T00:01:00Z" }, "/b.mp4", "second");
  const all = await watch.getInbox();
  assert.equal(all[all.length - 1].videoId, "zzz");
  const item = all.filter((i) => i.videoId === "zzz");
  assert.equal(item.length, 1);
  assert.deepEqual(item[0].clips, ["/a.mp4", "/b.mp4"]);
  assert.equal(item[0].note, "first\nsecond");
  assert.equal(item[0].foundAt, "2026-12-06T00:00:00Z", "the first sighting time is kept");
});

// ---------- round 5: reads that time out really stop ----------

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const guarded = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms).unref())]);

test("the real transcribe: calls that are cancelled all settle, and the shared queue is free again", async () => {
  const core = await import("../src/core.js");
  const limiter = core.limiter as unknown as { max: number; run<T>(fn: () => Promise<T>): Promise<T> };
  const realFetch = globalThis.fetch;
  let fetches = 0;
  // A fetch that settles only when its signal aborts: a request that hangs.
  globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise((_, reject) => {
      fetches++;
      const fail = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      if (init?.signal?.aborted) return fail();
      init?.signal?.addEventListener("abort", fail, { once: true });
    })) as typeof fetch;
  try {
    const seg: HlsSegment = { seq: 1, start: 0, dur: 5, url: "http://fake.invalid/seg1.ts", pdt: T0 };
    const n = limiter.max + 2; // every slot taken, two more waiting
    const acs = Array.from({ length: n }, () => new AbortController());
    const calls = acs.map((ac) => live.realDeps.transcribe([seg], ac.signal).then(() => "finished", (e: Error) => e));
    await pause(100);
    assert.equal(fetches, limiter.max, "every slot is busy with a hanging download");
    for (const ac of acs) ac.abort();
    const results = await guarded(Promise.all(calls), 3000, "the cancelled transcriptions");
    assert.ok(results.every((r) => r instanceof Error), "every call rejected");
    const t0 = Date.now();
    assert.equal(await guarded(limiter.run(async () => "started"), 200, "a new job"), "started");
    assert.ok(Date.now() - t0 < 200);
  } finally {
    globalThis.fetch = realFetch;
  }
});

for (const [what, limitMs] of [["fetchPlaylist", 30_000], ["transcribe", 180_000]] as const) {
  test(`the signal handed to ${what} is aborted when its time limit passes`, async () => {
    const said = T0 + 400_000;
    const w = world({ startNow: T0 + 130_000, speech: [{ at: said, words: ["Breaking", "news", "tonight."] }] });
    (w.info as { id: string }).id = `signal-limit-${what}`;
    let calls = 0;
    let calledAt = 0;
    let abortedAt = 0;
    let abortedWhenCalled: boolean | undefined;
    const real = w.deps[what]! as (...a: unknown[]) => Promise<unknown>;
    const h = await live.followLive({
      url: "u",
      phrases: ["breaking news"],
      minutes: 12,
      outDir: "/clips",
      deps: {
        ...w.deps,
        [what]: async (...a: unknown[]) => {
          if (++calls !== 3) return real(...a);
          const signal = a[a.length - 1] as AbortSignal;
          calledAt = w.clock();
          abortedWhenCalled = signal.aborted;
          signal.addEventListener("abort", () => (abortedAt = w.clock()), { once: true });
          return new Promise(() => {});
        },
      },
    });
    await h.done;
    assert.equal(abortedWhenCalled, false);
    assert.ok(abortedAt > 0, "the signal was aborted");
    assert.ok(abortedAt - calledAt >= limitMs, `aborted ${(abortedAt - calledAt) / 1000}s after the call, limit ${limitMs / 1000}s`);
    assert.equal(h.status().reason, "time is up");
  });
}

test("the signal handed to a playlist read is aborted at once when stop() interrupts it, and a stop with nothing waiting reads no more", async () => {
  const w = world({ startNow: T0 + 130_000, speech: [] });
  (w.info as { id: string }).id = "stop-nothing-waiting";
  let reads = 0;
  let stopAt = 0;
  let abortedAt = -1;
  let stopped: Promise<void> | undefined;
  let hungSignal: AbortSignal | undefined;
  let h!: Awaited<ReturnType<typeof live.followLive>>;
  h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    minutes: 60,
    outDir: "/clips",
    deps: {
      ...w.deps,
      fetchPlaylist: async (url, signal) => {
        if (++reads < 4) return w.deps.fetchPlaylist!(url);
        hungSignal = signal;
        signal!.addEventListener("abort", () => (abortedAt = w.clock()), { once: true });
        stopAt = w.clock();
        stopped = h.stop();
        return new Promise<HlsSegment[]>(() => {});
      },
    },
  });
  await guarded(h.done, 5000, "the follow");
  await stopped;
  assert.equal(h.status().reason, "stopped");
  assert.equal(reads, 4, "no second read after the interrupted one");
  assert.ok(hungSignal?.aborted);
  assert.equal(abortedAt, stopAt, "aborted by the stop request, not by the 30 s limit");
  assert.ok(w.clock() - stopAt < 30_000, `the fake clock moved ${(w.clock() - stopAt) / 1000}s after the stop`);
});

test("stop() with a clip waiting and reads that hang: the follow ends at the drain limit (90 s, plus at most 1 s) and flushes the clip", async () => {
  const said = T0 + 150_000;
  const w = world({ startNow: T0 + 130_000, speech: [{ at: said, words: ["Breaking", "news", "tonight."] }] });
  (w.info as { id: string }).id = "drain-bound";
  let triggered = false;
  let stopAt = 0;
  let stopped: Promise<void> | undefined;
  let waitingAtStop = -1;
  const reads: { startedAt: number; limit?: number }[] = [];
  let h!: Awaited<ReturnType<typeof live.followLive>>;
  h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    // 40 s after the phrase: its end has not aired when stop() is called, so the clip is genuinely waiting.
    after: 40,
    minutes: 60,
    outDir: "/clips",
    onEvent: (e) => void (triggered ||= e.type === "trigger"),
    deps: {
      ...w.deps,
      fetchPlaylist: async (url, signal) => {
        if (!triggered) return w.deps.fetchPlaylist!(url);
        const at = w.clock();
        const read: { startedAt: number; limit?: number } = { startedAt: at };
        reads.push(read);
        signal!.addEventListener("abort", () => (read.limit = w.clock() - at), { once: true });
        if (!stopped) {
          stopAt = at;
          waitingAtStop = w.jobs.length;
          stopped = h.stop();
        }
        return new Promise<HlsSegment[]>(() => {});
      },
    },
  });
  await guarded(h.done, 5000, "the follow");
  await stopped;
  assert.equal(h.status().reason, "stopped");
  assert.equal(waitingAtStop, 0, "no clip had been cut when stop() was called: it was still waiting");
  // The bound is on the flush: the moment the waiting clip is handed to the cutter. After that the follow still waits
  // for the cut and its inbox write, which is real file I/O and takes a different amount of fake time on every machine.
  assert.equal(w.jobs.length, 1, "the waiting clip was flushed");
  const flushedAfter = w.jobs[0].at - stopAt;
  assert.ok(flushedAfter <= 90_000 + 1000, `flushed ${flushedAfter / 1000}s of fake time after the stop; the bound is 90 s (DRAIN_MAX_MS) plus 1 s`);
  const took = w.clock() - stopAt;
  assert.ok(took <= 90_000 + 1000 + 5 * 60_000, `took ${took / 1000}s of fake time after the stop; past the flush only the cut wait (5 min at most) remains`);
  const limits = reads.map((r) => r.limit ?? Infinity);
  assert.ok(limits.slice(1).every((l) => l <= 30_000), `limits ${limits}`);
  // Each read in the drain gets at most the time left until the deadline (and at least a second).
  for (const r of reads.slice(1)) {
    const left = Math.max(1000, 90_000 - (r.startedAt - stopAt));
    assert.ok((r.limit ?? Infinity) <= left, `a read started ${(r.startedAt - stopAt) / 1000}s into the drain had a limit of ${r.limit}, more than the ${left} left`);
  }
  assert.ok(limits.some((l) => l < 30_000), `a read near the deadline got less than its normal limit (limits ${limits})`);
});

// ---------- round 5: the stall check ----------

test("a stall of 60 s or more ends the follow without any metadata lookup", async () => {
  const w = world({ startNow: T0 + 130_000, stall: { from: T0 + 200_000, to: Infinity }, speech: [] });
  (w.info as { id: string }).id = "stall-no-lookup";
  let lookups = 0;
  const h = await live.followLive({
    url: "u",
    phrases: ["x"],
    minutes: 60,
    pollSec: 70,
    outDir: "/clips",
    deps: { ...w.deps, peekInfo: async () => (lookups++, w.info) },
  });
  await guarded(h.done, 5000, "the follow");
  assert.equal(h.status().reason, "the stream ended");
  assert.equal(lookups, 0);
});

test("a metadata lookup that times out during a stall leaves one warning, and the follow listens on when the playlist moves again", async () => {
  const said = T0 + 330_000;
  const w = world({ startNow: T0 + 130_000, stall: { from: T0 + 200_000, to: T0 + 240_000 }, speech: [{ at: said, words: ["Breaking", "news", "tonight."] }] });
  (w.info as { id: string }).id = "stall-lookup-timeout";
  let lookups = 0;
  const h = await live.followLive({
    url: "u",
    phrases: ["breaking news"],
    minutes: 8,
    outDir: "/clips",
    deps: { ...w.deps, peekInfo: () => (lookups++, new Promise<RawInfo>(() => {})) },
  });
  await guarded(h.done, 5000, "the follow");
  const st = h.status();
  assert.equal(lookups, 1);
  assert.equal(st.warnings.filter((x) => /^Could not check whether the stream is still live: The metadata lookup timed out after (30|31|32|33|34|35) s$/.test(x)).length, 1, st.warnings.join(" | "));
  assert.equal(st.reason, "time is up", "the stream was still live");
  assert.equal(w.jobs.length, 1, "it kept listening and heard the phrase");
});

test("a metadata lookup that never returns does not delay the end of a frozen stream past 60 s of stall", async () => {
  const stallFrom = T0 + 200_000;
  const w = world({ startNow: T0 + 130_000, stall: { from: stallFrom, to: Infinity }, speech: [] });
  (w.info as { id: string }).id = "stall-lookup-hangs";
  let lookups = 0;
  const h = await live.followLive({
    url: "u",
    phrases: ["x"],
    minutes: 60,
    pollSec: 5,
    outDir: "/clips",
    deps: { ...w.deps, peekInfo: () => (lookups++, new Promise<RawInfo>(() => {})) },
  });
  await guarded(h.done, 5000, "the follow");
  const st = h.status();
  assert.equal(st.reason, "the stream ended");
  assert.equal(lookups, 1, "one lookup; at 60 s of stall the stream is over without another");
  assert.equal(st.warnings.filter((x) => x.startsWith("Could not check whether the stream is still live:")).length, 1, st.warnings.join(" | "));
  // The stall starts at the last new segment, at or before stallFrom; it ends at 60 s, found at the next poll (5 s), plus the 1 s allowance.
  const bound = stallFrom + 60_000 + 5000 + 1000;
  assert.ok(w.clock() <= bound, `ended ${(w.clock() - stallFrom) / 1000}s after the stall began; the bound is 66 s (before the cap: about 125 s)`);
});

test("a stall whose lookups fail: one warning per stall, and the stream is over when the stall reaches 60 s, not after a second lookup", async () => {
  const w = world({ startNow: T0 + 130_000, stall: { from: T0 + 200_000, to: Infinity }, speech: [] });
  (w.info as { id: string }).id = "stall-lookup-fails";
  let lookups = 0;
  let firstLookupAt = 0;
  const h = await live.followLive({
    url: "u",
    phrases: ["x"],
    minutes: 60,
    pollSec: 5,
    outDir: "/clips",
    deps: {
      ...w.deps,
      peekInfo: async () => {
        firstLookupAt ||= w.clock();
        throw new Error(`network down ${++lookups}`);
      },
    },
  });
  await guarded(h.done, 5000, "the follow");
  const st = h.status();
  assert.equal(st.reason, "the stream ended");
  assert.ok(lookups >= 2, "it asked on more than one turn");
  assert.equal(st.warnings.filter((x) => /^Could not check whether the stream is still live: network down/.test(x)).length, 1, st.warnings.join(" | "));
  assert.ok(w.clock() - firstLookupAt <= 35_000, `ended ${(w.clock() - firstLookupAt) / 1000}s after the first lookup`);
});
