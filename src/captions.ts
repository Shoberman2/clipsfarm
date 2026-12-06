/**
 * Cleans the words that get burned into a viral clip: removes sound tags,
 * applies explicit spelling corrections and conservatively fixes names the
 * captions misheard (YouTube's auto-captions wrote "invidious" for "NVIDIA's").
 *
 * Only the burned-in captions are touched. The transcript agents read through
 * get_transcript / search_transcript is left exactly as YouTube wrote it.
 * Pure functions, no I/O apart from the lazily loaded common-word list.
 */
import { readFileSync } from "node:fs";
import type { RawInfo, Word } from "./core.js";

export interface Correction {
  from: string;
  to: string;
}

/** A replacement that was applied, so the agent can see it and veto it. */
export interface CaptionFix {
  from: string;
  to: string;
  count: number;
  auto: boolean;
}

/** Internal: a word a correction already rewrote. Automatic fixes never touch it. */
type FixedWord = Word & { locked?: boolean };

// ---------- a. sound tags ----------

/**
 * Splits one token at its bracket tags. Returns the speech outside the tags
 * (several pieces when a tag sits in the middle: "Hello(laughs)there") and the
 * bracket depth after the token. A closer with nothing open is ordinary text.
 */
function outsideTag(text: string, depth: number): { parts: string[]; depth: number } {
  const parts: string[] = [];
  let cur = "";
  for (const ch of text) {
    if (ch === "[" || ch === "(") {
      if (depth === 0) {
        parts.push(cur);
        cur = "";
      }
      depth++;
    } else if ((ch === "]" || ch === ")") && depth > 0) depth--;
    else if (depth === 0) cur += ch;
  }
  parts.push(cur);
  return { parts, depth };
}

/** The speech left in a token once its tags are cut out: ♪ and a leading ">>" go too. Empty when nothing is left. */
function speechOf(parts: string[]): string {
  const pieces = parts.map((p) => p.replace(/[♪♫]/g, "").replace(/^>{2,}/, "").trim()).filter((p) => p && !/^>+$/.test(p));
  // A piece that is only punctuation ("Hello[Music],") sticks to the piece before it.
  return pieces.reduce((acc, p, i) => (i > 0 && /^[\p{P}]+$/u.test(p) ? acc + p : acc ? `${acc} ${p}` : p), "");
}

/**
 * Removes non-speech markers, which can span several word tokens:
 * "[BLANK_AUDIO]", "[snorts]", "[ __ ]", "(upbeat" + "music)", "♪♪", ">>".
 * Speech glued to a tag in the same token stays ("[Music]Welcome" -> "Welcome",
 * "so[laughs" + "loudly]yes" -> "so" + "yes"); each kept token keeps its own times.
 * An opener that never closes within a few tokens is treated as ordinary text
 * rather than swallowing the rest of the clip.
 */
export function dropNonSpeech(words: Word[]): Word[] {
  const MAX_TAG_TOKENS = 12;
  const out: Word[] = [];
  const emit = (w: Word, parts: string[]) => {
    const text = speechOf(parts);
    if (!text) return;
    if (text === w.text) out.push(w);
    // What is left of a token after its tag is cut out must contain speech: "[applause]." leaves no lone ".".
    else if (/[\p{L}\p{N}]/u.test(text)) out.push({ ...w, text });
  };
  let depth = 0;
  let held: { w: Word; parts: string[] }[] = [];
  for (const w of words) {
    const r = outsideTag(w.text, depth);
    depth = r.depth;
    if (depth === 0 && !held.length) {
      emit(w, r.parts); // ordinary token, or a tag that opened and closed inside it
      continue;
    }
    held.push({ w, parts: r.parts });
    if (depth === 0) {
      // The tag closed: drop what it covered, keep the speech around it.
      for (const h of held) emit(h.w, h.parts);
      held = [];
    } else if (held.length > MAX_TAG_TOKENS) {
      // Never closed: it was probably a stray bracket in real speech.
      out.push(...held.map((h) => ({ ...h.w, text: h.w.text.replace(/[[\]()]/g, "") })).filter((h) => h.text));
      held = [];
      depth = 0;
    }
  }
  // A tag left open at the end of the clip is dropped, like a closed one, but speech outside the tags stays.
  for (const h of held) emit(h.w, h.parts);
  return out;
}

// ---------- text helpers ----------

/** Lowercase letters and digits only. */
export function normalise(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Rough sound-alike key: consonant skeleton of the normalised word. A soft g
 * ("ge", "gi", "gy", "dge") counts as j, so "genson" and "jensen" share a key.
 */
export function skeleton(norm: string): string {
  return norm
    .replace(/dg(?=[eiy])/g, "j")
    .replace(/g(?=[eiy])/g, "j")
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/c/g, "k")
    .replace(/q/g, "k")
    .replace(/z/g, "s")
    .replace(/x/g, "ks")
    .replace(/[aeiouhwy]/g, "")
    .replace(/(.)\1+/g, "$1");
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** 1 for identical, 0 for nothing in common. */
export function similarity(a: string, b: string): number {
  const len = Math.max(a.length, b.length);
  return len ? 1 - levenshtein(a, b) / len : 1;
}

interface Parts {
  lead: string;
  /** The word without surrounding punctuation or a possessive. */
  base: string;
  /** "'s" / "’s" if the word was possessive. */
  poss: string;
  /** The word without surrounding punctuation, possessive included. */
  core: string;
  trail: string;
}

function parts(text: string): Parts {
  const m = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su.exec(text)!;
  const [, lead, core, trail] = m;
  const p = /^(.+?)(['’]s)$/i.exec(core);
  return { lead, core, trail, base: p ? p[1] : core, poss: p ? p[2] : "" };
}

/** Double quotes, straight and curly: whisper writes them into its text and they dangle on 1-3 word captions. */
const QUOTES = /["“”„«»]/g;

/** Removes double-quote characters from caption words (apostrophes stay). A word that was only quotes is dropped. */
export function dropQuotes(words: Word[]): Word[] {
  const out: Word[] = [];
  for (const w of words) {
    const text = w.text.replace(QUOTES, "");
    if (text === w.text) out.push(w);
    else if (text.trim()) out.push({ ...w, text });
  }
  return out;
}

// ---------- b. explicit corrections ----------

/** "a=b;open ai=OpenAI" -> corrections. Undefined when there are none. */
export function parseFixes(value: string | undefined): { from: string; to: string }[] | undefined {
  const out = (value ?? "")
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      const from = i > 0 ? p.slice(0, i).trim() : "";
      const to = i > 0 ? p.slice(i + 1).trim() : "";
      if (!from || !to) throw new Error(`--fix expects "from=to" (e.g. --fix "open ai=OpenAI"); got "${p}"`);
      return { from, to };
    });
  return out.length ? out : undefined;
}


/**
 * Case-insensitive whole-word replacements that ignore surrounding
 * punctuation. `from` may be several words: the replacement spans the first
 * word's start to the last word's end. A `to` of one word gives one caption
 * word; a `to` of several words gives that many, sharing the time by length.
 * Trailing punctuation and a possessive 's on the matched text stay on the
 * (last word of the) replacement.
 */
export function applyCorrections(words: Word[], corrections: Correction[] | undefined): { words: FixedWord[]; fixes: CaptionFix[] } {
  let cur: FixedWord[] = words.map((w) => ({ ...w }));
  const counts = new Map<Correction, number>();
  const usable = (corrections ?? [])
    .map((c) => ({ c, tokens: c.from.trim().split(/\s+/).map(normalise).filter(Boolean) }))
    .filter((x) => typeof x.c.to === "string" && x.c.to.trim() && x.tokens.length)
    // Longer phrases first, so "open ai" wins over "open".
    .sort((a, b) => b.tokens.length - a.tokens.length);

  for (const { c, tokens } of usable) {
    const to = c.to.trim();
    const out: FixedWord[] = [];
    for (let i = 0; i < cur.length; ) {
      const slice = cur.slice(i, i + tokens.length);
      let keepPoss = "";
      const hit =
        slice.length === tokens.length &&
        slice.every((w, k) => {
          if (w.locked) return false;
          const p = parts(w.text);
          if (normalise(p.core) === tokens[k]) return true;
          if (k === tokens.length - 1 && p.poss && normalise(p.base) === tokens[k]) {
            keepPoss = p.poss;
            return true;
          }
          return false;
        });
      if (!hit) {
        out.push(cur[i]);
        i++;
        continue;
      }
      const first = parts(slice[0].text);
      const last = parts(slice[slice.length - 1].text);
      // A replacement of several words ("boosters and ignition") stays several caption words, sharing the
      // time of what they replace by length: one long token would not fit the frame.
      const pieces = to.split(/\s+/);
      const [t0, t1] = [slice[0].start, slice[slice.length - 1].end];
      const total = pieces.reduce((n, x) => n + x.length, 0);
      let done = 0;
      pieces.forEach((piece, k) => {
        const start = t0 + ((t1 - t0) * done) / total;
        done += piece.length;
        out.push({
          start,
          end: t0 + ((t1 - t0) * done) / total,
          text: `${k === 0 ? first.lead : ""}${piece}${k === pieces.length - 1 ? `${keepPoss}${last.trail}` : ""}`,
          locked: true,
        });
      });
      counts.set(c, (counts.get(c) ?? 0) + 1);
      i += tokens.length;
    }
    cur = out;
  }
  const fixes: CaptionFix[] = [];
  for (const [c, count] of counts) fixes.push({ from: c.from, to: c.to, count, auto: false });
  return { words: cur, fixes };
}

// ---------- c. automatic name fixes ----------

let common: Set<string> | undefined | null;

/** Common English words (SCOWL sizes 10-35). Undefined if the list can't be read. */
export function commonWords(): Set<string> | undefined {
  if (common === undefined) {
    try {
      const file = readFileSync(new URL("../assets/words/common-en.txt", import.meta.url), "utf8");
      common = new Set(file.split(/\r?\n/).filter(Boolean));
    } catch {
      common = null;
    }
  }
  return common ?? undefined;
}

let names: Set<string> | undefined | null;

/**
 * Common US surnames and given names (Census 2010 and SSA baby names, see
 * assets/words/README.md). A name in this list is only rewritten on a close
 * spelling match. Undefined if the list can't be read.
 */
export function knownNames(): Set<string> | undefined {
  if (names === undefined) {
    try {
      const file = readFileSync(new URL("../assets/words/names-en.txt", import.meta.url), "utf8");
      names = new Set(file.split(/\r?\n/).filter(Boolean));
    } catch {
      names = null;
    }
  }
  return names ?? undefined;
}

const MAX_TERMS = 60;

/**
 * Distinctive names from a video's metadata: capitalised or digit-bearing
 * words (at least 4 letters/digits) that aren't common English words.
 * Possessives are reduced to their base ("NVIDIA's" -> "NVIDIA").
 */
export function buildVocabulary(
  info: Partial<Pick<RawInfo, "title" | "channel" | "uploader" | "chapters" | "tags" | "description">>,
): string[] {
  const common = commonWords();
  if (!common) return [];
  const sources: string[] = [
    info.title ?? "",
    info.channel ?? "",
    info.uploader ?? "",
    ...(info.chapters ?? []).map((c) => c.title ?? ""),
    ...(info.tags ?? []),
    (info.description ?? "").replace(/(?:https?:\/\/|www\.)\S+/gi, " ").slice(0, 600),
  ];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const src of sources)
    for (const raw of src.split(/[\s,;:!?()[\]{}"“”|/\\]+/)) {
      const { base } = parts(raw);
      const n = normalise(base);
      if (!base || n.length < 4 || seen.has(n)) continue;
      if (!/[A-Z0-9]/.test(base) || !/\p{L}/u.test(base)) continue;
      if (common.has(n)) continue;
      seen.add(n);
      terms.push(base);
      if (terms.length >= MAX_TERMS) return terms;
    }
  return terms;
}

/** Initial prompt for whisper.cpp: the vocabulary joined by ", ", capped near 200 characters. */
export function vocabularyPrompt(terms: string[], maxChars = 200): string | undefined {
  let out = "";
  for (const t of terms) {
    const next = out ? `${out}, ${t}` : t;
    if (next.length > maxChars) break;
    out = next;
  }
  return out || undefined;
}

interface Term {
  display: string;
  n: string;
  sk: string;
  skS: string;
}

const SIMILAR = 0.55;
const SIMILAR_CAPITALISED = 0.8;
const SIMILAR_JOINED = 0.8;

/** Best term for a normalised word, or undefined on no match or a tie. */
function bestTerm(n: string, terms: Term[], min: number, minSkeleton = 3): { term: Term; plural: boolean } | undefined {
  const sk = skeleton(n);
  if (sk.length < minSkeleton) return undefined;
  const hits: { term: Term; plural: boolean; sim: number }[] = [];
  for (const t of terms) {
    const plain = sk === t.sk ? similarity(n, t.n) : 0;
    const plural = sk === t.skS ? similarity(n, `${t.n}s`) : 0;
    const sim = Math.max(plain, plural);
    if (sim >= min) hits.push({ term: t, plural: plural > plain, sim });
  }
  hits.sort((a, b) => b.sim - a.sim);
  if (!hits.length || (hits[1] && hits[1].sim === hits[0].sim)) return undefined;
  return hits[0];
}

/**
 * Fixes caption words that are clearly a mishearing of a vocabulary term.
 * Conservative on purpose: common words and words that are already
 * vocabulary terms are never touched; a tie between two terms is skipped.
 * A word that is a known name ("Johnson") needs a close spelling match
 * (0.8) whatever its case; any other word needs 0.55. `opts.names` replaces
 * the shipped name list (`null`: pretend it can't be read, which falls back to
 * guessing from a capital letter in the middle of a sentence).
 */
export function autoFixNames(
  words: Word[],
  vocabulary: string[],
  opts: { names?: Set<string> | null } = {},
): { words: FixedWord[]; fixes: CaptionFix[] } {
  const common = commonWords();
  const nameList = opts.names === undefined ? knownNames() : opts.names ?? undefined;
  const terms: Term[] = vocabulary
    .map((display) => ({ display, n: normalise(display) }))
    .filter((t) => t.n.length >= 4)
    .map((t) => ({ ...t, sk: skeleton(t.n), skS: skeleton(`${t.n}s`) }));
  if (!common || !terms.length) return { words: words.map((w) => ({ ...w })), fixes: [] };
  const known = new Set(terms.map((t) => t.n));
  const counts = new Map<string, CaptionFix>();
  const note = (from: string, to: string) => {
    const key = `${from.toLowerCase()}\u0000${to}`;
    const f = counts.get(key);
    if (f) f.count++;
    else counts.set(key, { from, to, count: 1, auto: true });
  };

  const out: FixedWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const w: FixedWord = words[i];
    const next: FixedWord | undefined = words[i + 1];
    const p = parts(w.text);
    const n = normalise(p.base);
    if (w.locked || !n) {
      out.push(w);
      continue;
    }

    // Two adjacent words that join into a term: "open ai" -> "OpenAI".
    if (next && !next.locked) {
      const q = parts(next.text);
      const nb = normalise(q.base);
      const joined = n + nb;
      if (
        nb &&
        !p.poss && // a possessive can only end the pair
        joined.length >= 4 &&
        !known.has(n) &&
        !known.has(nb) &&
        !common.has(joined)
      ) {
        const hit = bestTerm(joined, terms, SIMILAR_JOINED, 2);
        if (hit) {
          const poss = hit.plural ? "'s" : q.poss;
          const to = `${hit.term.display}${poss}`;
          out.push({ start: w.start, end: next.end, text: `${p.lead}${to}${q.trail}`, locked: true });
          note(`${p.core} ${q.core}`, to);
          i++;
          continue;
        }
      }
    }

    // A single mis-heard word. Needs 5+ characters; common words and names we already know are left alone.
    if (n.length >= 5 && !known.has(n) && !common.has(n)) {
      // Without the name list, a capital letter in mid-sentence is the only sign of a name.
      const protectedName = nameList
        ? nameList.has(n)
        : i > 0 && /^\p{Lu}/u.test(p.core) && !/[.!?]["'”’)]*$/.test(words[i - 1].text);
      const hit = bestTerm(n, terms, protectedName ? SIMILAR_CAPITALISED : SIMILAR);
      if (hit) {
        const to = `${hit.term.display}${hit.plural ? "'s" : p.poss}`;
        out.push({ ...w, text: `${p.lead}${to}${p.trail}`, locked: true });
        note(p.core, to);
        continue;
      }
    }
    out.push(w);
  }
  return { words: out, fixes: [...counts.values()] };
}

// ---------- all three steps ----------

export interface CleanOptions {
  corrections?: Correction[];
  /** Default true. */
  autoFix?: boolean;
  /** Names from the video's metadata (see buildVocabulary). */
  vocabulary?: string[];
}

/** Sound tags and double quotes out, then corrections, then name fixes. Returns new words (the input isn't modified) and what was changed. */
export function cleanCaptionWords(words: Word[], opts: CleanOptions = {}): { words: Word[]; fixes: CaptionFix[] } {
  const stripped = dropQuotes(dropNonSpeech(words));
  const explicit = applyCorrections(stripped, opts.corrections);
  const auto = opts.autoFix === false ? { words: explicit.words, fixes: [] as CaptionFix[] } : autoFixNames(explicit.words, opts.vocabulary ?? []);
  return {
    words: auto.words.map(({ start, end, text }) => ({ start, end, text })),
    fixes: [...explicit.fixes, ...auto.fixes],
  };
}
