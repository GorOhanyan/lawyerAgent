/**
 * Code-side repair of the model answer (no LLM): a verbatim quote for every example, norms only from the found
 * articles, mixed Latin/Cyrillic typos.
 */
import { findQuote, normalize, quotedSpans, type Normalized } from "./quotes";
import type { CaseFragment, NormFragment } from "./types";

export const NOT_CHECKED = "(не проверено по базе)";
const NO_CASES = /в базе похожих дел не нашлось/i;

const H2 = /^##\s*(.+?)\s*$/;
const LIST_ITEM = /^\s*(?:[-*]|\d+\.)\s+/;

/** Line range [from, to) of the section whose "##" heading starts with `title` (case-insensitive). */
function sectionRange(lines: string[], title: string): [number, number] | null {
  const from = lines.findIndex((l) => H2.exec(l)?.[1]?.toLowerCase().startsWith(title.toLowerCase()));
  if (from < 0) return null;
  let to = lines.findIndex((l, i) => i > from && H2.test(l));
  if (to < 0) to = lines.length;
  return [from + 1, to];
}

const stemsOf = (s: string): Set<string> =>
  new Set((s.toLowerCase().replace(/ё/g, "е").match(/[а-яa-z]{4,}/g) ?? []).map((w) => w.slice(0, 5)));

/** Sentences of a fragment, in order. */
export function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * The sentence of `fragment` that shares the most words with `claim` (>= minOverlap shared stems, 40..300 chars,
 * no quotation marks inside so it survives the quote parser). Null when nothing fits.
 */
export function pickSentence(fragment: string, claim: string, minOverlap = 2): string | null {
  const want = stemsOf(claim);
  let best: { s: string; score: number } | null = null;
  for (const s of sentencesOf(fragment)) {
    if (s.length < 40 || s.length > 300 || /[«»„“”"]/.test(s)) continue;
    let score = 0;
    for (const w of stemsOf(s)) if (want.has(w)) score++;
    if (score >= minOverlap && (!best || score > best.score)) best = { s, score };
  }
  return best?.s ?? null;
}

export interface ExampleInput {
  text: string;
  cases: CaseFragment[];
  decisionTexts: Map<string, string>;
}

/**
 * Every item of "## Примеры решений" must carry a quotation that occurs verbatim in its decision. An item whose
 * quotation is missing or does not verify gets the best-matching verbatim sentence of the fragment the model
 * cited (then of the other fragments of the same decision); an item with no suitable sentence is removed.
 */
export function ensureExampleQuotes(input: ExampleInput): { text: string; substituted: number; removed: number } {
  const lines = input.text.split("\n");
  const range = sectionRange(lines, "Примеры решений");
  if (!range) return { text: input.text, substituted: 0, removed: 0 };
  const byN = new Map(input.cases.map((c) => [c.n, c]));
  const docs = new Map<string, [Normalized, string]>();
  const doc = (id: string) => {
    const raw = input.decisionTexts.get(id);
    if (raw === undefined) return null;
    let d = docs.get(id);
    if (!d) docs.set(id, (d = [normalize(raw), raw]));
    return d;
  };
  let substituted = 0;
  let removed = 0;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i < range[0] || i >= range[1] || !LIST_ITEM.test(line)) {
      out.push(line);
      continue;
    }
    if (NO_CASES.test(line)) {
      out.push(line);
      continue;
    }
    const first = /\[C(\d+)/.exec(line);
    const cited = first ? byN.get(Number(first[1])) : undefined;
    const d = cited && doc(cited.decisionId);
    if (!cited || !d) {
      removed++;
      continue;
    }
    const spans = quotedSpans(line);
    if (spans.some((sp) => findQuote(sp.inner, d[0], d[1]))) {
      out.push(line);
      continue;
    }
    // claim = the line without markers, plus the words of the rejected quotation
    const claim = line.replace(/\[C\d+(?:\s*[,;]\s*C?\d+)*\]/g, " ");
    const frags = [cited, ...input.cases.filter((c) => c.decisionId === cited.decisionId && c !== cited)];
    let sentence: string | null = null;
    let marker = cited.n;
    for (const f of frags) {
      const s = pickSentence(f.text, claim);
      if (s && findQuote(s, d[0], d[1])) {
        sentence = s;
        marker = f.n;
        break;
      }
    }
    if (!sentence) {
      removed++;
      continue;
    }
    substituted++;
    const body = spans.reduceRight((acc, sp) => acc.slice(0, sp.start) + acc.slice(sp.end), line).replace(/\s+$/, "");
    out.push(`${body.replace(/[\s,;:—-]+$/, "")}. «${sentence}» [C${marker}]`.replace(/\.\.\s/g, ". "));
  }
  let text = out.join("\n");
  const after = sectionRange(text.split("\n"), "Примеры решений");
  if (after && !text.split("\n").slice(after[0], after[1]).some((l) => l.trim())) {
    const ls = text.split("\n");
    ls.splice(after[0], 0, "", "Подтверждённых дословных цитат для примеров подобрать не удалось.");
    text = ls.join("\n");
  }
  return { text, substituted, removed };
}

/** "26", "39.20", "123.16-1" (the hyphenated index belongs to the number; "10-12" is a range). */
const ARTICLE = /(?:ст(?:атья|атьи|атье|атью|атей)|ст\.|ст\.ст\.)\s*(\d+(?:\.\d+(?:-\d+(?![\d.]*\d))?)?)/gi;
const articlesIn = (s: string): string[] => [...s.matchAll(ARTICLE)].map((m) => m[1]!);

/**
 * Articles may only come from the database: those given to the model ([N#]) and those quoted in the shown decision
 * fragments. In the "## Нормы" section an item about any other article is removed; elsewhere the first mention of
 * such an article is followed by "(не проверено по базе)".
 */
export function checkNorms(text: string, norms: NormFragment[], cases: CaseFragment[]): { text: string; unverified: string[] } {
  const known = new Set<string>();
  for (const n of norms) for (const a of articlesIn(n.label)) known.add(a);
  for (const c of cases) for (const a of articlesIn(c.text)) known.add(a);
  const lines = text.split("\n");
  const range = sectionRange(lines, "Нормы");
  const flagged = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const inNorms = range !== null && i >= range[0] && i < range[1];
    const mentions = articlesIn(line);
    const bad = mentions.filter((a) => !known.has(a));
    if (inNorms && LIST_ITEM.test(line)) {
      // verified items start with the bold requisites the code printed ("**ст. 43 Закон …**")
      const printed = /^\s*(?:[-*]|\d+\.)\s+\*\*/.test(line);
      if (bad.length || (!printed && mentions.length === 0)) {
        bad.forEach((a) => flagged.add(a));
        continue;
      }
    } else if (bad.length) {
      for (const a of new Set(bad)) {
        if (flagged.has(a)) continue;
        flagged.add(a);
        // after the mention "ст. 61 ГПК РФ": place the note after the act abbreviation when there is one
        const re = new RegExp(`(ст(?:атья|атьи|атье|атью|атей)?\\.?\\s*${a.replace(".", "\\.")}(?![.-]?\\d)(?:\\s+(?:[А-ЯЁ][А-ЯЁа-яё]{1,8}\\s*(?:РФ|России)?|Закона?\\s+[«"][^»"]{1,60}[»"]))?)`, "i");
        line = line.replace(re, `$1 ${NOT_CHECKED}`);
      }
    }
    out.push(line);
  }
  return { text: out.join("\n").replace(/\n{3,}/g, "\n\n"), unverified: [...flagged] };
}

/** Latin letters that look like Cyrillic ones. */
const LATIN_TO_CYR: Record<string, string> = {
  a: "а", c: "с", e: "е", o: "о", p: "р", x: "х", y: "у",
  A: "А", B: "В", C: "С", E: "Е", H: "Н", K: "К", M: "М", O: "О", P: "Р", T: "Т", X: "Х", Y: "У",
};

export interface ScriptFix {
  text: string;
  /** "registroванной" -> fixed words as before -> after. */
  fixed: { from: string; to: string }[];
  /** Mixed-alphabet words with no safe replacement. */
  unfixed: string[];
  /** Whole Latin words (4+ letters) in the Russian text: not fixed, only reported. */
  latin: string[];
}

/** Words mixing Latin and Cyrillic letters: fixed when every Latin letter has a Cyrillic twin, else reported. Quotations are left alone. */
export function fixMixedScripts(text: string): ScriptFix {
  const fixed: { from: string; to: string }[] = [];
  const unfixed: string[] = [];
  const latin: string[] = [];
  const fixPart = (part: string) =>
    part.replace(/[\p{L}]+/gu, (w) => {
      if (!/[A-Za-z]/.test(w)) return w;
      if (!/[А-Яа-яЁё]/.test(w)) {
        if (w.length >= 4) latin.push(w);
        return w;
      }
      const letters = [...w].filter((c) => /[A-Za-z]/.test(c));
      if (letters.every((c) => LATIN_TO_CYR[c])) {
        const to = [...w].map((c) => LATIN_TO_CYR[c] ?? c).join("");
        fixed.push({ from: w, to });
        return to;
      }
      unfixed.push(w);
      return w;
    });
  // quotations and link targets "](/cases/…)" are not touched
  const out = text
    .split(/(«[^»\n]*»|\]\([^)\n]*\))/)
    .map((part, i) => (i % 2 === 1 ? part : fixPart(part)))
    .join("");
  return { text: out, fixed, unfixed, latin };
}
