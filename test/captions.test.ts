import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCorrections, autoFixNames, buildVocabulary, cleanCaptionWords, commonWords, dropNonSpeech, dropQuotes, knownNames, parseFixes, skeleton,
  vocabularyPrompt,
} from "../src/captions.js";
import { dropNonSpeech as viralDrop, whisperArgs } from "../src/viral.js";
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

test("dropNonSpeech keeps speech glued to a tag in the same token", () => {
  const w = (text: string, i: number): Word => ({ start: i, end: i + 0.5, text });
  const out = dropNonSpeech([w("[Music]Welcome", 0), w("back", 1)]);
  assert.deepEqual(out, [w("Welcome", 0), w("back", 1)]);
  assert.equal(texts(dropNonSpeech(words("Thanks[applause] everyone"))), "Thanks everyone");
  assert.equal(texts(dropNonSpeech(words("Hello(laughs)there friend"))), "Hello there friend");
  // A tag spanning tokens keeps the speech outside it; each token keeps its own times.
  const span = dropNonSpeech([w("so[laughs", 0), w("loudly]yes", 1), w("ok", 2)]);
  assert.deepEqual(span, [w("so", 0), w("yes", 1), w("ok", 2)]);
  // A token that is only a tag is still dropped, and a lone closer stays ordinary text.
  assert.equal(texts(dropNonSpeech(words("[Music] go 1) first"))), "go 1) first");
});

test("dropNonSpeech keeps speech outside a tag that never closes at the end of the clip", () => {
  const w = (text: string, i: number): Word => ({ start: i, end: i + 0.5, text });
  assert.deepEqual(dropNonSpeech([w("[Music]Welcome[laughter", 0)]), [w("Welcome", 0)]);
  assert.deepEqual(dropNonSpeech([w("so", 0), w("[Music]Welcome[laughter", 1), w("and", 2), w("more", 3)]), [w("so", 0), w("Welcome", 1)]);
  // A tag that only opens and has no speech around it is still dropped.
  assert.equal(texts(dropNonSpeech(words("thanks (upbeat music"))), "thanks");
});

test("dropNonSpeech: punctuation after a removed tag sticks to the word before it", () => {
  const w = (text: string, i: number): Word => ({ start: i, end: i + 0.5, text });
  assert.deepEqual(dropNonSpeech([w("Hello[Music],", 0)]), [w("Hello,", 0)]);
  assert.deepEqual(dropNonSpeech([w("Hello[Music]...", 0)]), [w("Hello...", 0)]);
  assert.deepEqual(dropNonSpeech([w("Hello(laughs)there", 0)]), [w("Hello there", 0)]);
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
  // Johnson is a known name, so it is protected in lowercase too (YouTube auto-captions write names in lowercase).
  assert.equal(texts(cleanCaptionWords(words("then johnson walked in"), { vocabulary: vocab }).words), "then johnson walked in");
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

// ---------- round 2: soft g, the name list, quotes, whisper arguments ----------

test("skeleton: a soft g sounds like j, a hard g does not", () => {
  assert.equal(skeleton("genson"), skeleton("jensen"));
  assert.equal(skeleton("genson"), "jnsn");
  assert.equal(skeleton("gary"), "gr");
  assert.equal(skeleton("gus"), "gs");
  assert.equal(skeleton("gold"), "gld");
  assert.equal(skeleton("edgin"), skeleton("ejin"));
  assert.equal(skeleton("dodgy"), skeleton("doji"));
});

test("the name list ships, is lowercase and knows the protected names", () => {
  const n = knownNames()!;
  assert.ok(n.size > 5000);
  for (const w of ["johnson", "jensen", "huang", "smith", "gary"]) assert.ok(n.has(w), w);
  for (const w of ["genson", "invidious", "apply"]) assert.ok(!n.has(w), w);
  assert.ok([...n].every((w) => w.length >= 3 && w === w.toLowerCase() && /^[a-z0-9]+$/.test(w)));
});

test("auto fix: a mid-sentence 'Genson,' becomes 'Jensen,' (soft g)", () => {
  const r = autoFixNames(words("He said Genson, because of that"), ["Jensen"]);
  assert.equal(texts(r.words), "He said Jensen, because of that");
  assert.deepEqual(r.fixes, [{ from: "Genson", to: "Jensen", count: 1, auto: true }]);
});

test("auto fix: known names are protected whatever their case, other words are fixed at the normal threshold", () => {
  for (const w of ["Johnson", "johnson", "JOHNSON,"]) assert.equal(texts(autoFixNames(words(`then ${w} came`), ["Jensen"]).words), `then ${w} came`);
  // A capitalised word that is not a name, and the same word in lowercase and at the start of a sentence.
  for (const w of ["Genson", "genson"]) assert.equal(texts(autoFixNames(words(`then ${w} came`), ["Jensen"]).words), "then Jensen came");
  assert.equal(texts(autoFixNames(words("Genson came"), ["Jensen"]).words), "Jensen came");
  // A known name that is close enough (0.83) is still fixed.
  assert.equal(texts(autoFixNames(words("then Jenson came"), ["Jensen"]).words), "then Jensen came");
});

test("auto fix: without the name list it falls back to the mid-sentence capital rule", () => {
  const fix = (text: string) => texts(autoFixNames(words(text), ["Jensen"], { names: null }).words);
  assert.equal(fix("then Johnson walked in"), "then Johnson walked in"); // capital in mid-sentence: 0.8
  assert.equal(fix("then johnson walked in"), "then Jensen walked in"); // the old behaviour
  assert.equal(fix("Johnson walked in"), "Jensen walked in");
  // An explicit list replaces the shipped one.
  assert.equal(texts(autoFixNames(words("then johnson walked in"), ["Jensen"], { names: new Set(["johnson"]) }).words), "then johnson walked in");
});

test("dropQuotes removes straight and curly double quotes, keeps apostrophes", () => {
  const out = dropQuotes(words('He said, "Genson, because “work” and „x“ «y» it\'s ‘ok’ "'));
  assert.equal(texts(out), "He said, Genson, because work and x y it's ‘ok’");
  assert.equal(texts(dropQuotes(words('lifetime." That\'s'))), "lifetime. That's");
  assert.equal(texts(dropQuotes(words('" "" ok'))), "ok");
  const input = words('"a"');
  assert.equal(dropQuotes(input)[0].start, input[0].start);
});

test("cleanCaptionWords strips quotes and fixes the name in one pass", () => {
  const r = cleanCaptionWords(words('He said, "Genson, because of NVIDIA\'s work." That\'s time'), { vocabulary: buildVocabulary(NVIDIA) });
  assert.equal(texts(r.words), "He said, Jensen, because of NVIDIA's work. That's time");
});

test("whisperArgs: the prompt covers the whole clip only when whisper supports --carry-initial-prompt", () => {
  const base = ["-m", "m.bin", "-f", "a.wav", "-ml", "1", "-sow", "-oj", "-of", "out", "-np"];
  assert.deepEqual(whisperArgs("m.bin", "a.wav", "out"), base);
  assert.deepEqual(whisperArgs("m.bin", "a.wav", "out", undefined, true), base);
  assert.deepEqual(whisperArgs("m.bin", "a.wav", "out", "NVIDIA, Jensen", false), [...base, "--prompt", "NVIDIA, Jensen"]);
  assert.deepEqual(whisperArgs("m.bin", "a.wav", "out", "NVIDIA, Jensen", true), [...base, "--prompt", "NVIDIA, Jensen", "--carry-initial-prompt"]);
});

test("dropNonSpeech: a tag followed only by punctuation leaves nothing behind", () => {
  const w = (text: string, i: number) => ({ text, start: i, end: i + 0.5 });
  const out = dropNonSpeech([w("Thanks", 0), w("[applause].", 1), w("(laughs),", 2), w("Next", 3), w("...", 4)]);
  // The two tag tokens are gone whole; a token that never had a tag is left as it was.
  assert.deepEqual(out.map((x) => x.text), ["Thanks", "Next", "..."]);
});

test("applyCorrections: a replacement of several words stays several caption words", () => {
  const w: Word[] = [
    { text: "one,", start: 0, end: 1 },
    { text: "(boosters", start: 1, end: 2 },
    { text: "and", start: 2, end: 2.5 },
    { text: "engines.", start: 2.5, end: 4 },
    { text: "And", start: 4, end: 5 },
  ];
  const r = applyCorrections(w, [{ from: "boosters and engines", to: "boosters and ignition" }]);
  assert.deepEqual(r.words.map((x) => x.text), ["one,", "(boosters", "and", "ignition.", "And"]);
  // The three words share 1..4 s by length (8, 3 and 8 letters), in order, with no gaps.
  const [b, a, i] = r.words.slice(1, 4);
  assert.equal(b.start, 1);
  assert.ok(Math.abs(b.end - (1 + (3 * 8) / 19)) < 1e-9);
  assert.equal(a.start, b.end);
  assert.equal(i.start, a.end);
  assert.equal(i.end, 4);
  assert.deepEqual(r.fixes, [{ from: "boosters and engines", to: "boosters and ignition", count: 1, auto: false }]);
  // One word in, two words out, with the possessive kept on the last.
  const p = applyCorrections([{ text: "Skytime's", start: 0, end: 1 }], [{ from: "skytime", to: "sky crane" }]);
  assert.deepEqual(p.words.map((x) => x.text), ["sky", "crane's"]);
});
