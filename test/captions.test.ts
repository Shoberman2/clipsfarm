import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCorrections, autoFixNames, buildVocabulary, cleanCaptionWords, commonWords, dropNonSpeech, parseFixes, skeleton, vocabularyPrompt,
} from "../src/captions.js";
import { dropNonSpeech as viralDrop } from "../src/viral.js";
import type { Word } from "../src/core.js";

const words = (text: string): Word[] => text.split(" ").map((t, i) => ({ start: i * 0.4, end: i * 0.4 + 0.3, text: t }));
const texts = (w: Word[]) => w.map((x) => x.text).join(" ");

const NVIDIA = { title: "How NVIDIA's Jensen Huang Wants to be Remembered" };

test("the common-word list ships and behaves as the fixes require", () => {
  const c = commonWords()!;
  assert.ok(c.size > 20000);
  assert.ok(!c.has("invidious"));
  for (const w of ["apply", "video", "apple", "open"]) assert.ok(c.has(w), w);
});

test("dropNonSpeech strips YouTube-style sound tags, including ones spanning tokens", () => {
  const out = dropNonSpeech(words("so [snorts] he said [ __ ] right (audience laughs) and >> then ♪ la ♪ ok [Music]"));
  assert.equal(texts(out), "so he said right and then la ok");
  assert.equal(texts(dropNonSpeech(words("[laughter]"))), "");
  assert.equal(texts(dropNonSpeech(words("(applause) thanks >>Hello"))), "thanks Hello");
  assert.equal(viralDrop, dropNonSpeech, "viral.ts re-exports it");
});

test("dropNonSpeech keeps real words when a bracket never closes", () => {
  const long = "( " + "word ".repeat(30);
  const out = dropNonSpeech(words(long.trim()));
  assert.ok(out.length >= 25);
});

test("applyCorrections: whole words, punctuation and possessives kept", () => {
  const r = applyCorrections(words("ask Jenson, and Jenson's team about jensons"), [{ from: "jenson", to: "Jensen" }]);
  assert.equal(texts(r.words), "ask Jensen, and Jensen's team about jensons");
  assert.deepEqual(r.fixes, [{ from: "jenson", to: "Jensen", count: 2, auto: false }]);
});

test("applyCorrections: several words collapse into one spanning the first start to the last end", () => {
  const w = words("we use open ai every day");
  const r = applyCorrections(w, [{ from: "Open AI", to: "OpenAI" }]);
  assert.equal(texts(r.words), "we use OpenAI every day");
  const merged = r.words[2];
  assert.equal(merged.start, w[2].start);
  assert.equal(merged.end, w[3].end);
});

test("applyCorrections ignores empty entries and no-ops", () => {
  const r = applyCorrections(words("hello there"), [{ from: "", to: "x" }, { from: "hello", to: "" }, { from: "nothing", to: "x" }]);
  assert.equal(texts(r.words), "hello there");
  assert.deepEqual(r.fixes, []);
});

test("vocabulary: distinctive names only, bases of possessives", () => {
  const v = buildVocabulary({
    ...NVIDIA,
    channel: "Cleo Abram",
    tags: ["nvidia", "GPT-4o"],
    description: "Watch at https://youtu.be/dQw4w9WgXcQ with Sam Altman of OpenAI. Apple pie is nice.",
    chapters: [{ title: "Intro to CUDA", start_time: 0, end_time: 1 }],
  });
  for (const t of ["NVIDIA", "Jensen", "Huang", "Abram", "OpenAI", "CUDA", "Altman"]) assert.ok(v.includes(t), `${t} in ${v}`);
  for (const t of ["How", "Wants", "Remembered", "Apple", "NVIDIA's", "dQw4w9WgXcQ", "nvidia"]) assert.ok(!v.includes(t), `${t} not in ${v}`);
});

test("auto fix: 'invidious' becomes NVIDIA's from the title", () => {
  const r = cleanCaptionWords(words("because of invidious work"), { vocabulary: buildVocabulary(NVIDIA) });
  assert.equal(texts(r.words), "because of NVIDIA's work");
  assert.deepEqual(r.fixes, [{ from: "invidious", to: "NVIDIA's", count: 1, auto: true }]);
});

test("auto fix: a capitalised mid-sentence Johnson stays Johnson", () => {
  const vocab = buildVocabulary(NVIDIA);
  assert.equal(texts(cleanCaptionWords(words("then Johnson walked in"), { vocabulary: vocab }).words), "then Johnson walked in");
  // The same word in lowercase is close enough to the name to be fixed.
  assert.equal(texts(cleanCaptionWords(words("then johnson walked in"), { vocabulary: vocab }).words), "then Jensen walked in");
});

test("auto fix: common words are never touched", () => {
  const vocab = buildVocabulary({ title: "The Apple Story" });
  assert.ok(!vocab.includes("Apple"));
  assert.equal(texts(autoFixNames(words("please apply now"), ["Apple"]).words), "please apply now");
});

test("auto fix: two words merge into one term", () => {
  const r = cleanCaptionWords(words("what open ai did and chat gpt, too"), { vocabulary: ["OpenAI", "ChatGPT"] });
  assert.equal(texts(r.words), "what OpenAI did and ChatGPT, too");
  assert.deepEqual(r.fixes.map((f) => f.to), ["OpenAI", "ChatGPT"]);
});

test("auto fix: a tie between two terms is skipped, and unrelated words are left alone", () => {
  assert.equal(texts(autoFixNames(words("said Jansen today"), ["Jensen", "Jonsen"]).words), "said Jansen today");
  assert.equal(texts(autoFixNames(words("completely different sentence here"), ["NVIDIA", "Jensen"]).words), "completely different sentence here");
});

test("autoFix:false leaves names alone while explicit corrections still apply", () => {
  const vocabulary = buildVocabulary(NVIDIA);
  const r = cleanCaptionWords(words("invidious and Jenson, [snorts] ok"), {
    autoFix: false, vocabulary, corrections: [{ from: "jenson", to: "Jensen" }],
  });
  assert.equal(texts(r.words), "invidious and Jensen, ok");
  assert.deepEqual(r.fixes, [{ from: "jenson", to: "Jensen", count: 1, auto: false }]);
});

test("explicit corrections win over automatic fixes", () => {
  const r = cleanCaptionWords(words("because of invidious work"), {
    vocabulary: buildVocabulary(NVIDIA), corrections: [{ from: "invidious", to: "Nvidia" }],
  });
  assert.equal(texts(r.words), "because of Nvidia work");
  assert.deepEqual(r.fixes.map((f) => f.auto), [false]);
});

test("cleanCaptionWords doesn't modify its input", () => {
  const input = words("because of invidious [snorts] work");
  const copy = JSON.stringify(input);
  cleanCaptionWords(input, { vocabulary: ["NVIDIA"], corrections: [{ from: "work", to: "job" }] });
  assert.equal(JSON.stringify(input), copy);
});

test("skeleton and prompt helpers", () => {
  assert.equal(skeleton("invidious".replace("i", "")), skeleton("nvidias"));
  assert.equal(vocabularyPrompt(["NVIDIA", "Jensen"]), "NVIDIA, Jensen");
  assert.equal(vocabularyPrompt([]), undefined);
  const long = vocabularyPrompt(Array.from({ length: 80 }, (_, i) => `Name${i}abc`))!;
  assert.ok(long.length <= 200);
});

test("--fix parsing: pairs separated by ;", () => {
  assert.deepEqual(parseFixes("open ai=OpenAI; jenson=Jensen"), [
    { from: "open ai", to: "OpenAI" },
    { from: "jenson", to: "Jensen" },
  ]);
  assert.equal(parseFixes(undefined), undefined);
  assert.throws(() => parseFixes("nonsense"), /from=to/);
});
