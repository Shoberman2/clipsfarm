import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Isolate state and make failures cheap before the modules read their settings.
const HOME = mkdtempSync(path.join(os.tmpdir(), "clipsfarm-signals-"));
process.env.CLIPSFARM_HOME = HOME;
process.env.CLIPSFARM_NO_NOTIFY = "1";
process.env.CLIPSFARM_RETRIES = "0";
const s = await import("../src/signals.js");
const w = await import("../src/watch.js");
const { buildPickPrompt } = await import("../src/pick.js");
type RawInfo = import("../src/core.js").RawInfo;

const heat = (duration: number, peaks: Record<number, number>) =>
  Array.from({ length: 100 }, (_, i) => {
    const start = (i * duration) / 100;
    return { start_time: start, end_time: start + duration / 100, value: peaks[i] ?? 0.2 };
  });

const baseInfo = (extra: Partial<RawInfo> = {}): RawInfo => ({ id: "abc", title: "Test video", duration: 1000, ...extra });

// ---------- timestamps ----------

test("findTimestamps reads m:ss, mm:ss and h:mm:ss and skips clock times and invalid ones", () => {
  const secs = (t: string) => s.findTimestamps(t).map((x) => x.seconds);
  assert.deepEqual(secs("at 2:05 he says it"), [125]);
  assert.deepEqual(secs("12:34 this part killed me"), [754]);
  assert.deepEqual(secs("1:02:03 wow"), [3723]);
  assert.deepEqual(secs("0:05 and 10:00"), [5, 600]);
  assert.deepEqual(secs("the call is at 3:30pm"), [], "a clock time is not a timestamp");
  assert.deepEqual(secs("call me at 3:30 PM"), []);
  assert.deepEqual(secs("score was 2:75 lol"), [], "seconds above 59 are not a time");
  assert.deepEqual(secs("version 1.2:30"), [], "part of a longer number");
  assert.deepEqual(secs("no times here"), []);
});

test("commentMentions drops out-of-range times and chapter lists", () => {
  const comments = [
    { text: "5:00 best part", likes: 10 },
    { text: "20:00 is past the end", likes: 5 },
    { text: "0:10 intro 1:00 one 2:00 two 3:00 three", likes: 500 }, // four timestamps: a chapter list
    { text: "nothing to see", likes: 1 },
    { text: "2:00 and 4:00", likes: 0 }, // two timestamps: both count
  ];
  const { mentions, timestamped } = s.commentMentions(comments, 600);
  assert.equal(timestamped, 2);
  assert.deepEqual(mentions.map((m) => m.t).sort((a, b) => a - b), [120, 240, 300]);
});

test("a timestamp at or beyond the duration is ignored", () => {
  const { mentions } = s.commentMentions([{ text: "10:00 the very end", likes: 1 }], 600);
  assert.equal(mentions.length, 0);
});

test("mentions are weighted by 1 + log10(1 + likes)", () => {
  const { mentions } = s.commentMentions([{ text: "1:00 a", likes: 0 }, { text: "1:00 b", likes: 99 }, { text: "1:00 c", likes: 999 }], 600);
  assert.deepEqual(mentions.map((m) => m.weight), [1, 3, 4]);
});

test("quoteOf removes timestamps, tidies and trims to about 80 characters", () => {
  assert.equal(s.quoteOf("12:34 - this part killed me"), "this part killed me");
  assert.equal(s.quoteOf("12:34"), "");
  assert.equal(s.quoteOf('he said "hi" at 1:05\nreally'), "he said 'hi' at really");
  const long = s.quoteOf(`3:00 ${"word ".repeat(40)}`);
  assert.ok(long.length <= 80 && long.endsWith("…"), long);
});

test("likesText", () => {
  assert.equal(s.likesText(999), "999");
  assert.equal(s.likesText(1234), "1.2k");
  assert.equal(s.likesText(12000), "12k");
});

// ---------- clustering ----------

test("mentions within 12 s cluster; a cluster runs from 3 s before to about 30 s after", () => {
  const mentions = [
    { t: 100, weight: 2, likes: 100, quote: "this part killed me" },
    { t: 108, weight: 1, likes: 0, quote: "lol" },
    { t: 115, weight: 1, likes: 3, quote: "" },
    { t: 400, weight: 1, likes: 5, quote: "later" },
  ];
  const leads = s.clusterMentions(mentions, 1000);
  assert.equal(leads.length, 2);
  assert.equal(leads[0].start, 97);
  assert.equal(leads[0].end, 130);
  assert.equal(leads[0].kind, "comments");
  assert.equal(leads[0].evidence, '3 comments point here; top (100 likes): "this part killed me"');
  assert.equal(leads[1].evidence, '1 comment points here; top (5 likes): "later"');
  assert.ok(leads[0].score > leads[1].score, "more weight, higher score");
});

test("a comment that is only a timestamp still counts but is not quoted", () => {
  const [lead] = s.clusterMentions([{ t: 50, weight: 1, likes: 2, quote: "" }], 600);
  assert.equal(lead.evidence, "1 comment points here");
});

test("cluster edges stay inside the video", () => {
  const [lead] = s.clusterMentions([{ t: 1, weight: 1, likes: 0, quote: "x" }, { t: 595, weight: 1, likes: 0, quote: "y" }].slice(0, 1), 20);
  assert.equal(lead.start, 0);
  assert.equal(lead.end, 20);
});

// ---------- live chat ----------

/** A line in the shape of yt-dlp's live_chat file (content anonymised). */
const chatLine = (sec: number, kind = "liveChatTextMessageRenderer") =>
  JSON.stringify({
    clickTrackingParams: "x",
    replayChatItemAction: {
      actions: [{ clickTrackingParams: "x", addChatItemAction: { item: { [kind]: { id: "m", message: { runs: [{ text: "hello" }] } } }, clientId: "c" } }],
      videoOffsetTimeMsec: String(Math.round(sec * 1000)),
    },
  });

/** Steady chat (2 messages per 10 s bucket for 600 s) with a burst of 30 messages around 300 s. */
function syntheticChat(): string {
  const lines: string[] = [JSON.stringify({ replayChatItemAction: { actions: [{ addChatItemAction: { item: { liveChatViewerEngagementMessageRenderer: {} } } }], videoOffsetTimeMsec: "0" } })];
  for (let b = 0; b < 60; b++) for (let k = 0; k < 2; k++) lines.push(chatLine(b * 10 + k * 3));
  for (let k = 0; k < 28; k++) lines.push(chatLine(300 + k * 0.3));
  lines.push("not json at all", chatLine(10, "liveChatPlaceholderItemRenderer"));
  return lines.join("\n");
}

test("parseChatOffsets counts messages only and skips unreadable lines", () => {
  const offsets = s.parseChatOffsets(syntheticChat());
  assert.equal(offsets.length, 120 + 28);
  assert.ok(offsets.includes(300));
});

test("chatBursts finds the burst, with its window and rate", () => {
  const leads = s.chatBursts(s.parseChatOffsets(syntheticChat()), 600);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].start, 280); // 20 s before the bucket starting at 300
  assert.equal(leads[0].end, 305);
  assert.match(leads[0].evidence, /^chat ran at 1[0-9](\.\d)?x its usual rate$/);
  assert.ok(leads[0].score > 0.5);
});

test("chatBursts needs at least 8 messages in a bucket, and at least 3x the usual", () => {
  const lines: string[] = [];
  for (let b = 0; b < 60; b++) for (let k = 0; k < 2; k++) lines.push(chatLine(b * 10 + k));
  for (let k = 0; k < 6; k++) lines.push(chatLine(200 + k)); // the 200 s bucket now holds 8 messages: 4x the median
  const leads = s.chatBursts(s.parseChatOffsets(lines.join("\n")), 600);
  assert.equal(leads.length, 1, "8 messages at 4x the median is a burst");
  const few = s.chatBursts(s.parseChatOffsets([...lines.slice(0, 120), ...Array.from({ length: 5 }, (_, k) => chatLine(200 + k))].join("\n")), 600);
  assert.equal(few.length, 0, "7 messages is under the floor of 8");
  const steady = s.chatBursts(s.parseChatOffsets(lines.slice(0, 120).join("\n")), 600);
  assert.equal(steady.length, 0, "steady chat has no burst");
  assert.deepEqual(s.chatBursts([], 600), []);
});

test("neighbouring burst buckets become one lead", () => {
  const lines: string[] = [];
  for (let b = 0; b < 60; b++) lines.push(chatLine(b * 10), chatLine(b * 10 + 1));
  for (const base of [300, 310, 320]) for (let k = 0; k < 12; k++) lines.push(chatLine(base + k * 0.5));
  const leads = s.chatBursts(s.parseChatOffsets(lines.join("\n")), 600);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].start, 280);
  assert.equal(leads[0].end, 325);
});

/** Steady chat (2 messages per 10 s slot) over 600 s with a long busy stretch: slots 30..40 at 12 messages, slot 34 at 30. */
function longBurstChat(): string {
  const lines: string[] = [];
  for (let b = 0; b < 60; b++) if (b < 30 || b > 40) lines.push(chatLine(b * 10), chatLine(b * 10 + 1));
  for (let b = 30; b <= 40; b++) for (let k = 0; k < (b === 34 ? 30 : 12); k++) lines.push(chatLine(b * 10 + k * 0.3));
  return lines.join("\n");
}

test("chatBursts records the busiest slot of a chained burst group as its peak", () => {
  const leads = s.chatBursts(s.parseChatOffsets(longBurstChat()), 600);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].start, 280);
  assert.equal(leads[0].end, 405);
  assert.equal(leads[0].peak, 340);
  // A single burst has its peak too.
  assert.equal(s.chatBursts(s.parseChatOffsets(syntheticChat()), 600)[0].peak, 300);
});

test("a chat lead longer than 60 s says where it peaks; a short one keeps its text", () => {
  const long = s.chatBursts(s.parseChatOffsets(longBurstChat()), 600)[0];
  assert.match(long.evidence, /^chat ran at \d+(\.\d)?x its usual rate, busiest at 5:40$/);
  const short = s.chatBursts(s.parseChatOffsets(syntheticChat()), 600)[0];
  assert.match(short.evidence, /^chat ran at 1[0-9](\.\d)?x its usual rate$/);
  // Over an hour in: h:mm:ss like the rest of the tool.
  const hour = s.chatBursts(
    s.parseChatOffsets(longBurstChat()).map((t) => t + 3600), 4300,
  );
  assert.match(hour[0].evidence, /busiest at 1:05:40$/);
});

// ---------- combining ----------

const lead = (kind: "comments" | "chat" | "replays", start: number, end: number, score: number, evidence = kind) => ({ kind, start, end, score, evidence });

test("combineLeads carries the chat peak to the signal; signals without chat have none", () => {
  const out = s.combineLeads([
    { ...lead("chat", 100, 300, 0.8, "chat busy, busiest at 3:00"), peak: 180 },
    lead("replays", 150, 180, 0.7),
    lead("comments", 600, 630, 0.6),
  ]);
  const merged = out.find((x) => x.kinds.includes("chat"))!;
  assert.equal(merged.peak, 180);
  assert.ok(merged.evidence.startsWith("chat busy, busiest at 3:00"));
  const plain = out.find((x) => !x.kinds.includes("chat"))!;
  assert.ok(!("peak" in plain));
  assert.ok(!("peak" in s.combineLeads([lead("replays", 0, 30, 0.7)])[0]));
});

test("overlapping leads from different sources merge; two sources outrank any single source", () => {
  const merged = s.combineLeads([
    lead("comments", 100, 133, 0.4, "c1"),
    lead("chat", 120, 145, 0.3, "ch1"),
    lead("comments", 500, 533, 1, "strong comments alone"),
    lead("replays", 800, 830, 1, "replay alone"),
  ]);
  assert.equal(merged.length, 3);
  const both = merged.find((x) => x.start === 100)!;
  assert.deepEqual(both.kinds, ["comments", "chat"]);
  assert.equal(both.end, 145);
  assert.equal(both.evidence, "c1; ch1");
  const alone = merged.filter((x) => x.kinds.length === 1);
  assert.ok(both.strength > Math.max(...alone.map((x) => x.strength)), "agreement beats any single source");
  assert.ok(alone.every((x) => x.strength > 0 && x.strength <= 0.55));
  const replay = merged.find((x) => x.kinds[0] === "replays")!;
  const comments = merged.find((x) => x.start === 500)!;
  assert.ok(comments.strength > replay.strength, "comments count for more than replays");
});

test("three sources reach the top of the scale and strength never leaves 0..1", () => {
  const [one] = s.combineLeads([lead("comments", 0, 30, 1), lead("chat", 5, 30, 1), lead("replays", 10, 40, 1)]);
  assert.deepEqual(one.kinds, ["comments", "chat", "replays"]);
  assert.ok(one.strength >= 0.9 && one.strength <= 1);
});

test("same-source leads never merge, and only the strongest 12 come back, in time order", () => {
  const many = Array.from({ length: 20 }, (_, i) => lead("comments", i * 100, i * 100 + 33, (i + 1) / 20));
  const out = s.combineLeads(many);
  assert.equal(out.length, 12);
  assert.deepEqual(out.map((x) => x.start), [...out.map((x) => x.start)].sort((a, b) => a - b));
  assert.equal(Math.min(...out.map((x) => x.start)), 800, "the 8 weakest (starts 0-700) are gone");
  const overlapping = s.combineLeads([lead("comments", 0, 40, 0.5), lead("comments", 20, 60, 0.5)]);
  assert.equal(overlapping.length, 2);
});

// ---------- getAudienceSignals with an injected yt-dlp ----------

function fakeYtdlp(opts: { comments?: object[] | null; chat?: string; failComments?: boolean; chatTimeout?: boolean; commentsTimeout?: boolean } = {}) {
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  const run = async (args: string[], timeoutMs?: number) => {
    calls.push({ args, timeoutMs });
    if (args.includes("--write-comments")) {
      if (opts.failComments) throw new Error("yt-dlp exited 1: boom");
      if (opts.commentsTimeout) throw Object.assign(new Error("yt-dlp timed out after 100s"), { timedOut: true });
      return JSON.stringify({ comments: opts.comments ?? null });
    }
    if (args.includes("live_chat")) {
      if (opts.chatTimeout) throw Object.assign(new Error("yt-dlp timed out after 90s"), { timedOut: true });
      if (opts.chat !== undefined) await writeFile(path.join(path.dirname(args[args.indexOf("-o") + 1]), "abc.live_chat.json"), opts.chat);
      return "";
    }
    throw new Error(`unexpected yt-dlp call: ${args.join(" ")}`);
  };
  return { run, calls };
}

const comment = (text: string, like_count: number) => ({ text, like_count, author: "someone", id: "x" });

test("getAudienceSignals combines comments, chat and replays from injected sources", async () => {
  const f = fakeYtdlp({
    comments: [comment("5:00 this part killed me", 1200), comment("5:05 same", 4), comment("thanks for the video", 9)],
    chat: syntheticChat(),
  });
  const info = baseInfo({ duration: 600, was_live: true, live_status: "was_live", heatmap: heat(600, { 50: 0.9 }) });
  const r = await s.getAudienceSignals("https://youtu.be/abc", { run: f.run, info });
  assert.deepEqual(r.warnings, []);
  assert.equal(r.sources.comments, 3);
  assert.equal(r.sources.timestamped, 2);
  assert.equal(r.sources.chatMessages, 148);
  assert.equal(r.sources.replays, true);
  const cm = f.calls.find((c) => c.args.includes("--write-comments"))!;
  assert.ok(cm.args.includes("youtube:comment_sort=top;max_comments=300,300,0,0"));
  assert.ok(cm.args.includes("--skip-download") && cm.args.includes("--no-playlist") && cm.args.includes("-J"));
  const chat = f.calls.find((c) => c.args.includes("live_chat"))!;
  assert.equal(chat.timeoutMs, 90_000);
  assert.ok(chat.args.includes("--write-subs"));
  const top = r.signals.find((x) => x.kinds.includes("comments"))!;
  assert.match(top.evidence, /^2 comments point here; top \(1\.2k likes\): "this part killed me"/);
  assert.ok(r.signals.some((x) => x.kinds.includes("chat")));
  assert.ok(r.signals.every((x) => x.strength >= 0 && x.strength <= 1 && x.end > x.start));
});

test("maxComments reaches the yt-dlp arguments", async () => {
  const f = fakeYtdlp({ comments: [] });
  await s.getAudienceSignals("https://youtu.be/abc", { run: f.run, info: baseInfo(), maxComments: 50 });
  assert.ok(f.calls[0].args.includes("youtube:comment_sort=top;max_comments=50,50,0,0"));
});

test("chat is skipped for videos that were not live and for ones over 4 hours", async () => {
  const f = fakeYtdlp({ comments: [] });
  await s.getAudienceSignals("u1", { run: f.run, info: baseInfo({ live_status: "not_live" }) });
  assert.equal(f.calls.filter((c) => c.args.includes("live_chat")).length, 0);
  const g = fakeYtdlp({ comments: [], chat: "" });
  await s.getAudienceSignals("u2", { run: g.run, info: baseInfo({ duration: 4 * 3600 + 1, was_live: true }) });
  assert.equal(g.calls.filter((c) => c.args.includes("live_chat")).length, 0);
});

test("a chat download that times out is skipped with a warning and nothing else is lost", async () => {
  const f = fakeYtdlp({ comments: [comment("1:00 nice", 5)], chatTimeout: true });
  const r = await s.getAudienceSignals("u", { run: f.run, info: baseInfo({ was_live: true }) });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /did not finish in 90s/);
  assert.equal(r.sources.chatMessages, undefined);
  assert.equal(r.signals.length, 1);
  assert.equal(f.calls.filter((c) => c.args.includes("live_chat")).length, 1, "a timeout is not retried");
});

test("a comments request gets its own 100 s limit; when it times out it is skipped with a warning and not retried", async () => {
  const f = fakeYtdlp({ commentsTimeout: true });
  const r = await s.getAudienceSignals("u", { run: f.run, info: baseInfo({ heatmap: heat(600, { 50: 0.9 }) }) });
  const asked = f.calls.filter((c) => c.args.includes("--write-comments"));
  assert.equal(asked.length, 1, "a timeout is not retried");
  assert.equal(asked[0].timeoutMs, 100_000);
  assert.deepEqual(r.warnings, ["Comments request did not finish in 100s; skipped comments."]);
  assert.equal(r.sources.comments, 0);
  assert.ok(r.signals.length >= 1, "the other sources still come through");
});

test("a live stream with no chat replay, disabled comments or no heatmap adds nothing and warns about nothing", async () => {
  const f = fakeYtdlp({ comments: null }); // chat download leaves no file
  const r = await s.getAudienceSignals("u", { run: f.run, info: baseInfo({ was_live: true }) });
  assert.deepEqual(r, { signals: [], sources: { comments: 0, timestamped: 0, replays: false }, warnings: [] });
});

test("a failing comments request warns but the replay peaks still come through", async () => {
  const f = fakeYtdlp({ failComments: true });
  const r = await s.getAudienceSignals("u", { run: f.run, info: baseInfo({ heatmap: heat(1000, { 40: 0.9 }) }) });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^Comments unavailable: .*boom/);
  assert.equal(r.signals.length, 1);
  assert.deepEqual(r.signals[0].kinds, ["replays"]);
  assert.equal(r.signals[0].evidence, "one of the most replayed parts");
});

test("a stream that is live right now yields nothing and makes no yt-dlp calls", async () => {
  const f = fakeYtdlp({ comments: [comment("1:00 x", 1)] });
  const r = await s.getAudienceSignals("u", { run: f.run, info: baseInfo({ is_live: true, duration: null }) });
  assert.equal(r.signals.length, 0);
  assert.equal(f.calls.length, 0);
});

test("formatSignals writes the compact lines, a strongest summary and the source counts", () => {
  const text = s.formatSignals({
    signals: [
      { start: 751, end: 784, strength: 0.92, kinds: ["comments", "chat"], evidence: "12 comments point here; chat ran at 4.1x its usual rate" },
      { start: 60, end: 90, strength: 0.3, kinds: ["replays"], evidence: "one of the most replayed parts" },
    ],
    sources: { comments: 300, timestamped: 41, chatMessages: 5210, replays: true },
    warnings: ["Live chat download did not finish in 90s; skipped chat."],
  });
  const lines = text.split("\n");
  assert.equal(lines[0], "Strongest: 12:31 (★0.92), 1:00 (★0.30)");
  assert.equal(lines[1], "[12:31-13:04] ★0.92 comments+chat: 12 comments point here; chat ran at 4.1x its usual rate");
  assert.equal(lines[2], "[1:00-1:30] ★0.30 replays: one of the most replayed parts");
  assert.equal(lines[3], "Sources: 300 comments fetched, 41 with timestamps; chat 5210 messages; most-replayed curve yes");
  assert.equal(lines[4], "Warning: Live chat download did not finish in 90s; skipped chat.");
  assert.match(s.formatSignals({ signals: [], sources: { comments: 0, timestamped: 0, replays: false }, warnings: [] }), /^No audience signals found/);
});

// ---------- the AI prompt ----------

const segs = [
  { start: 0, end: 5, text: "hello there" },
  { start: 5, end: 12, text: "and the payoff" },
];

test("the prompt lists audience signals where the replay sentence goes, and not both", () => {
  const signals = [{ start: 751, end: 784, evidence: 'one of the most replayed parts; 12 comments point here; top (1.2k likes): "this part killed me"' }];
  const p = buildPickPrompt("My Video", segs, 900, 2, 45, [300], undefined, signals);
  assert.match(p, /Spots viewers pointed at/);
  assert.ok(p.includes('- 751-784: one of the most replayed parts; 12 comments point here; top (1.2k likes): "this part killed me"'));
  assert.ok(!p.includes("most replayed\" peaks"), "peaks sentence is replaced when signals are passed");
  assert.match(p, /judge those spots by the rules below like any other moment/);
});

test("a signal with a chat peak gets the busiest second; lines without a peak are unchanged", () => {
  const signals = [
    { start: 3800, end: 4135, evidence: "chat ran at 10.6x its usual rate, busiest at 1:07:20; one of the most replayed parts", peak: 4040 },
    { start: 751, end: 784, evidence: "12 comments point here" },
  ];
  const p = buildPickPrompt("My Video", segs, 900, 2, 45, [], undefined, signals);
  assert.ok(p.includes("- 3800-4135: chat ran at 10.6x its usual rate, busiest at 1:07:20; one of the most replayed parts (busiest second: 4040)\n"));
  assert.ok(p.includes("- 751-784: 12 comments point here\n"));
  const without = buildPickPrompt("My Video", segs, 900, 2, 45, [], undefined, signals.map(({ peak: _peak, ...rest }) => rest));
  assert.equal(p.replace(" (busiest second: 4040)", ""), without);
});

test("without signals the prompt is exactly what it was", () => {
  const plain = buildPickPrompt("My Video", segs, 900, 2, 45);
  assert.ok(!plain.includes("Spots viewers pointed at"));
  assert.equal(buildPickPrompt("My Video", segs, 900, 2, 45, [], undefined, []), plain);
  const peaks = buildPickPrompt("My Video", segs, 900, 2, 45, [300, 610]);
  assert.ok(peaks.includes(`YouTube's "most replayed" peaks (seconds): 300, 610. Viewers rewound there`));
  assert.ok(!peaks.includes("Spots viewers pointed at"));
});

// ---------- watch: the audience picker, evidence and pick records ----------

const sig = (start: number, end: number, strength: number, evidence: string, kinds: ("comments" | "chat" | "replays")[] = ["comments"]) => ({
  start, end, strength, kinds, evidence,
});
const watchOf = (picker: import("../src/watch.js").Picker, extra = {}) =>
  ({ id: "w", query: "q", everyMinutes: 60, createdAt: "", picker, clipsPerVideo: 2, clipSeconds: 45, ...extra }) as import("../src/watch.js").Watch;
const audience = (signals: ReturnType<typeof sig>[]) => ({ signals, sources: { comments: 10, timestamped: 5, replays: false }, warnings: [] });

test("momentsFromSignals takes the strongest non-overlapping signals, snapped to caption lines", () => {
  const caps = [
    { start: 99, end: 104, text: "a" },
    { start: 104.5, end: 140, text: "b" },
    { start: 300, end: 330, text: "c" },
  ];
  const m = w.momentsFromSignals(
    [sig(100, 133, 0.5, "mid"), sig(110, 140, 0.4, "overlaps the first"), sig(300, 333, 0.9, "strongest"), sig(600, 633, 0.2, "weakest")],
    caps, 1000, 2, 45,
  );
  assert.equal(m.length, 2);
  assert.deepEqual(m.map((x) => x.evidence), ["mid", "strongest"], "time order, weakest and overlapping dropped");
  assert.ok(Math.abs(m[0].start - 98.7) < 0.01, "start snapped to the caption line at 99");
  assert.ok(m.every((x) => x.end - x.start >= 8 && x.end - x.start <= 46));
});

test("momentsFromSignals cuts a long chat signal around its peak, and leaves short ones alone", () => {
  // A 5-minute signal whose chat peaked late: the clip ends 10 s after the busiest slot starts and runs back 45 s.
  const long = { ...sig(3800, 4135, 0.89, "countdown", ["chat"]), peak: 4040 };
  const [m] = w.momentsFromSignals([long], [], 5000, 1, 45);
  const near = (got: number, want: number) => assert.ok(Math.abs(got - want) <= 0.5, `${got} is not near ${want}`); // the snap to caption lines adds a small pad
  near(m.end, 4050);
  near(m.start, 4005);
  // Never before the signal's start or past the video's end; the signal's own end does not cap it.
  const early = w.momentsFromSignals([{ ...sig(3800, 4135, 0.9, "x", ["chat"]), peak: 3810 }], [], 5000, 1, 45)[0];
  near(early.start, 3800);
  near(early.end, 3820);
  const late = w.momentsFromSignals([{ ...sig(3800, 4135, 0.9, "x", ["chat"]), peak: 4130 }], [], 5000, 1, 45)[0];
  near(late.end, 4140);
  // A chat lead ends 5 s after its last slot starts: when the busiest slot is the last one (80 to 90, signal ends at 85),
  // the pick still runs to the end of that slot.
  const lastSlot = w.momentsFromSignals([{ ...sig(10, 85, 0.9, "last slot", ["chat"]), peak: 80 }], [], 1000, 1, 45)[0];
  near(lastSlot.end, 90);
  near(lastSlot.start, 45);
  const tail = w.momentsFromSignals([{ ...sig(3800, 4135, 0.9, "x", ["chat"]), peak: 4130 }], [], 4120, 1, 45)[0];
  near(tail.end, 4120);
  // A signal no longer than the clip, with or without a peak, keeps today's rule: it starts where the signal starts.
  const short = w.momentsFromSignals([{ ...sig(300, 333, 0.9, "short", ["chat"]), peak: 320 }], [], 1000, 1, 45)[0];
  near(short.start, 300);
  near(short.end, 333);
  const noPeak = w.momentsFromSignals([sig(3800, 4135, 0.9, "no peak", ["chat"])], [], 5000, 1, 45)[0];
  near(noPeak.start, 3800);
  near(noPeak.end, 3845);
});

test('picker "audience" uses the signals and records why', async () => {
  const r = await w.chooseMoments(watchOf("audience"), baseInfo(), segs, audience([sig(100, 133, 0.7, "12 comments point here")]));
  assert.equal(r.method, "audience signals");
  assert.equal(r.moments.length, 1);
  assert.equal(r.moments[0].evidence, "12 comments point here");
  const none = await w.chooseMoments(watchOf("audience"), baseInfo(), segs, audience([]));
  assert.equal(none.method, "none");
  assert.match(none.warnings.join(), /No audience signals/);
});

test('"auto" without AI goes audience signals, then replay peaks, then the transcript heuristic', async () => {
  const noAI = { hasAI: async () => false };
  const a = await w.chooseMoments(watchOf("auto"), baseInfo(), segs, audience([sig(100, 133, 0.7, "e")]), noAI);
  assert.equal(a.method, "audience signals");
  const info = baseInfo({ heatmap: heat(1000, { 40: 0.9 }) });
  const b = await w.chooseMoments(watchOf("auto"), info, segs, undefined, noAI);
  assert.equal(b.method, "most-replayed peaks", "signals could not be fetched: the old replay fallback still works");
  const c = await w.chooseMoments(watchOf("auto"), baseInfo(), segs, audience([]), noAI);
  assert.equal(c.method, "none", "nothing at all");
});

test('"heatmap" still means replay peaks only, even when audience signals exist', async () => {
  const info = baseInfo({ heatmap: heat(1000, { 40: 0.9 }) });
  const r = await w.chooseMoments(watchOf("heatmap"), info, segs, audience([sig(100, 133, 0.9, "comments")]));
  assert.equal(r.method, "most-replayed peaks");
  assert.equal(r.moments[0].evidence, undefined, "this peak is nowhere near that signal");
});

test("evidence from overlapping signals is attached to moments chosen by any picker", async () => {
  const info = baseInfo({ heatmap: heat(1000, { 40: 0.9 }) }); // peak window is about 380-425
  const r = await w.chooseMoments(watchOf("heatmap"), info, segs, audience([sig(390, 420, 0.8, "3 comments point here", ["comments"]), sig(900, 930, 0.9, "far away")]));
  assert.equal(r.moments[0].evidence, "3 comments point here");
  const out = w.attachEvidence([{ start: 10, end: 50 }, { start: 200, end: 240 }], [sig(30, 60, 0.5, "x"), sig(40, 70, 0.9, "y")]);
  assert.equal(out[0].evidence, "y; x", "strongest first, at most two");
  assert.equal(out[1].evidence, undefined);
});

test("recordPicks lines up with the clips that rendered, in order", () => {
  const moments = [
    { start: 10, end: 50, hook: "First hook", score: 8, kind: "humor", why: "funny", description: "d1", evidence: "e1" },
    { start: 100, end: 140 },
    { start: 200.123, end: 240.456, kind: "story" },
  ];
  const results = [{ ok: true, path: "/out/a.mp4" }, { ok: false }, { ok: true, path: "/out/c.mp4" }];
  const records = w.recordPicks(moments, results, "AI (Claude)", "Title hook");
  const clips = results.filter((r) => r.ok).map((r) => r.path);
  assert.deepEqual(records.map((r) => r.path), clips);
  assert.deepEqual(records[0], { path: "/out/a.mp4", start: 10, end: 50, hook: "First hook", description: "d1", score: 8, kind: "humor", why: "funny", evidence: "e1", method: "AI (Claude)" });
  assert.deepEqual(records[1], { path: "/out/c.mp4", start: 200.12, end: 240.46, hook: "Title hook", kind: "story", method: "AI (Claude)" });
});

test("a state file saved before picks existed still loads", async () => {
  writeFileSync(
    path.join(HOME, "state.json"),
    JSON.stringify({
      watches: [],
      seen: {},
      inbox: [{ watchId: "w", videoId: "old", url: "u", title: "Old", foundAt: "2026-01-01", status: "clipped", clips: ["/x.mp4"], note: "Picked by transcript heuristic: 0:10" }],
    }),
  );
  const inbox = await w.getInbox();
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].picks, undefined);
  assert.deepEqual(inbox[0].clips, ["/x.mp4"]);
  assert.equal(await w.setInboxStatus("old", "done"), true);
});

test("exec kills a process that outlives its time limit", async () => {
  const { exec } = await import("../src/core.js");
  await assert.rejects(
    exec(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], 300),
    (e: Error & { timedOut?: boolean }) => e.timedOut === true && /timed out after 0s|timed out/.test(e.message),
  );
  assert.equal((await exec(process.execPath, ["-e", "console.log('ok')"], 20_000)).trim(), "ok");
});
