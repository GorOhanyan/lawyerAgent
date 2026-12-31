/**
 * Post-processing of the model answer, all by code: verbatim check of every quotation against the decision
 * text (no model involved), expansion of [C#]/[N#] markers into requisites taken from the database.
 */
import type { CaseFragment, NormFragment, QuoteCheck } from "./types";

/** Normalized text plus a map from normalized index to original index. */
export interface Normalized {
  text: string;
  map: number[];
}

const QUOTE_CHARS = /[«»„“”‟"]/;
const APOS = /[’‘`´]/;
const DASHES = /[‐‑‒–—―−]/;

/** Collapse whitespace; unify quotes, apostrophes, dashes and ё. Case is kept. */
export function normalize(text: string): Normalized {
  let out = "";
  const map: number[] = [];
  let prevSpace = true; // drops leading whitespace
  for (let i = 0; i < text.length; i++) {
    let c = text[i]!;
    if (/\s/.test(c) || c === " ") {
      if (prevSpace) continue;
      c = " ";
      prevSpace = true;
    } else {
      prevSpace = false;
      if (QUOTE_CHARS.test(c)) c = '"';
      else if (APOS.test(c)) c = "'";
      else if (DASHES.test(c)) c = "-";
      else if (c === "ё") c = "е";
      else if (c === "Ё") c = "Е";
    }
    out += c;
    map.push(i);
  }
  while (out.endsWith(" ")) {
    out = out.slice(0, -1);
    map.pop();
  }
  return { text: out, map };
}

const normPlain = (s: string) =>
  normalize(s).text.replace(/^["'\s.,;:()-]+|["'\s.,;:()-]+$/g, "");

export interface QuoteMatch {
  start: number;
  length: number;
}

/** Finds `quote` verbatim (after normalization) in `doc`; "…" / "..." inside the quote split it into ordered parts. */
export function findQuote(quote: string, doc: Normalized, original: string): QuoteMatch | null {
  const parts = quote
    .split(/…|\.{3}|\[\.{3}\]/)
    .map(normPlain)
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  let from = 0;
  let first = -1;
  let lastEnd = -1;
  for (const part of parts) {
    const at = doc.text.indexOf(part, from);
    if (at < 0) return null;
    if (first < 0) first = at;
    lastEnd = at + part.length;
    from = lastEnd;
  }
  const start = doc.map[first]!;
  const end = doc.map[lastEnd - 1]! + 1;
  return end > start && end <= original.length ? { start, length: end - start } : null;
}

export interface VerifyInput {
  text: string;
  cases: CaseFragment[];
  norms: NormFragment[];
  /** Full decision texts by decision id (decisions.text). */
  decisionTexts: Map<string, string>;
  /** Full texts of the shown norms by provision id. */
  normTexts?: Map<string, string>;
}

export interface VerifyResult {
  text: string;
  quotes: QuoteCheck;
  /** Fragment numbers [C#] the final text refers to. */
  citedCases: Set<number>;
  citedNorms: Set<number>;
  /** Decisions in order of their footnote number: decisionIds[i] is footnote [i + 1]. */
  decisionIds: string[];
}

/** Minimum length of an unverified quoted span that is deleted; shorter ones just lose their quotation marks. */
const DELETE_MIN = 30;

const MARKER = /\[C(\d+(?:\s*[,;]\s*C?\d+)*)\]/g;
const OPEN_CLOSE: Record<string, string> = { "«": "»", "„": "“", "“": "”", '"': '"' };

const ruDate = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return y && m && d ? `${d}.${m}.${y}` : iso;
};

/** At most this many footnotes in one sentence / one run of footnotes. */
export const MAX_FOOTNOTES = 3;

/** "Суд, дело № X от 01.02.2023" */
export const caseLabel = (c: CaseFragment) => `${c.court}, дело № ${c.caseNumber} от ${ruDate(c.date)}`;
export const caseHref = (c: Pick<CaseFragment, "decisionId">, o?: number, l?: number) =>
  `/cases/${c.decisionId}${o !== undefined && l !== undefined ? `?o=${o}&l=${l}#quote` : ""}`;
export const normLabel = (n: NormFragment) => `${n.label} ${n.act}`;

interface Span {
  start: number;
  end: number; // exclusive, includes both quote marks
  inner: string;
}

/** Quoted spans «…», „…“, "…" (no nesting; a span must not cross a paragraph break). */
export function quotedSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (let i = 0; i < text.length; i++) {
    const close = OPEN_CLOSE[text[i]!];
    if (!close) continue;
    let j = i + 1;
    while (j < text.length && text[j] !== close && text[j] !== "\n") j++;
    if (j < text.length && text[j] === close && j > i + 1) {
      spans.push({ start: i, end: j + 1, inner: text.slice(i + 1, j) });
      i = j;
    }
  }
  return spans;
}

/**
 * Verifies every quotation, rewrites markers. A quotation counts as verified only if it occurs verbatim in the
 * decision named by its own [C#] marker (the marker right after it, or the last one earlier in the same line),
 * or, without a marker, in any shown decision or norm. Unverified quotations are removed (long) or unquoted (short).
 */
export function verifyAnswer(input: VerifyInput): VerifyResult {
  const { cases, norms, decisionTexts } = input;
  const byN = new Map(cases.map((c) => [c.n, c]));
  const normCache = new Map<string, Normalized>();
  const docOf = (id: string, source: Map<string, string>): [Normalized, string] | null => {
    const raw = source.get(id);
    if (raw === undefined) return null;
    let n = normCache.get(id);
    if (!n) normCache.set(id, (n = normalize(raw)));
    return [n, raw];
  };

  const text = input.text.replace(/\[\[(.*?)\]\]/g, "$1");
  const spans = quotedSpans(text);
  const check: QuoteCheck = { verified: 0, rejected: 0 };
  /** Quote -> link target (case marker number + offsets) for verified quotes bound to a case. */
  const edits: { start: number; end: number; replacement: string; markerEnd?: number; link?: { n: number; o: number; l: number } }[] = [];

  const markerAt = (from: number, to: number): number | null => {
    const slice = text.slice(from, to);
    const m = /\[C(\d+)/.exec(slice);
    return m ? Number(m[1]) : null;
  };

  for (const sp of spans) {
    // marker right after the closing quote: «…» [C3] / «…»[C3] / «…» ([C3])
    const after = /^\s*\(?\s*\[C(\d+)/.exec(text.slice(sp.end, sp.end + 12));
    const lineStart = text.lastIndexOf("\n", sp.start - 1) + 1;
    let marker: number | null = after ? Number(after[1]) : null;
    if (marker === null) {
      // last marker earlier in the same line
      const before = [...text.slice(lineStart, sp.start).matchAll(/\[C(\d+)(?:\s*[,;]\s*C?\d+)*\]/g)];
      if (before.length) marker = markerAt(lineStart + before[before.length - 1]!.index, sp.start);
    }
    const quote = sp.inner;
    let hit: { n: number; m: QuoteMatch } | null = null;
    const cited = marker !== null ? byN.get(marker) : undefined;
    if (cited) {
      const d = docOf(cited.decisionId, decisionTexts);
      const m = d && findQuote(quote, d[0], d[1]);
      if (m) hit = { n: cited.n, m };
    } else if (marker === null) {
      for (const c of cases) {
        const d = docOf(c.decisionId, decisionTexts);
        const m = d && findQuote(quote, d[0], d[1]);
        if (m) {
          hit = { n: c.n, m };
          break;
        }
      }
    }
    if (!hit && marker === null && input.normTexts) {
      for (const [id, raw] of input.normTexts) {
        const d = docOf(`norm:${id}`, new Map([[`norm:${id}`, raw]]));
        if (d && findQuote(quote, d[0], d[1])) {
          hit = { n: 0, m: { start: 0, length: 0 } };
          break;
        }
      }
    }
    if (hit) {
      check.verified++;
      if (hit.n > 0) edits.push({ start: sp.start, end: sp.end, replacement: text.slice(sp.start, sp.end), link: { n: hit.n, o: hit.m.start, l: hit.m.length } });
    } else {
      check.rejected++;
      const plain = quote.trim();
      edits.push({ start: sp.start, end: sp.end, replacement: plain.length >= DELETE_MIN ? "" : plain });
    }
  }

  // Markers -> links. A marker directly after / before a verified quote links to that quote's exact range.
  const quoteLinkFor = new Map<number, { o: number; l: number }>(); // marker index -> link target
  for (const e of edits) {
    if (!e.link) continue;
    const m = /^\s*\(?\s*\[C(\d+)/.exec(text.slice(e.end, e.end + 12));
    if (m && Number(m[1]) === e.link.n) quoteLinkFor.set(e.end + m[0].length - m[1]!.length - 2, { o: e.link.o, l: e.link.l });
    // marker before the quote at the start of the line: "- [C3] — … «quote»"
    const lineStart = text.lastIndexOf("\n", e.start - 1) + 1;
    for (const mm of text.slice(lineStart, e.start).matchAll(/\[C(\d+)\]/g)) {
      if (Number(mm[1]) === e.link.n && !quoteLinkFor.has(lineStart + mm.index)) quoteLinkFor.set(lineStart + mm.index, { o: e.link.o, l: e.link.l });
    }
  }

  const citedCases = new Set<number>();
  const citedNorms = new Set<number>();
  const normByN = new Map(norms.map((n) => [n.n, n]));

  // Single pass: apply edits and marker rewrites in text order.
  edits.sort((a, b) => a.start - b.start);
  let out = "";
  let pos = 0;
  const rewriteMarkers = (chunk: string, base: number): string =>
    chunk
      .replace(MARKER, (whole, list: string, idx: number) => {
        const nums = list.split(/[,;]/).map((x) => Number(x.replace(/\D/g, "")));
        const at = base + idx;
        const atLineStart = /^\s*(?:[-*]|\d+\.)?\s*$/.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at));
        const refs = nums.flatMap((n, k) => {
          const c = byN.get(n);
          if (!c) return [];
          citedCases.add(n);
          const target = k === 0 ? quoteLinkFor.get(base + idx) : undefined;
          return [cite(c.decisionId, target?.o ?? c.start, target?.l ?? c.end - c.start)];
        });
        if (!refs.length) return "";
        const first = byN.get(nums.find((n) => byN.has(n))!)!;
        // a marker opening a list item: the requisites come from the DB, footnotes follow them
        return atLineStart ? `**${caseLabel(first)}** ${refs.join("")}` : refs.join("");
      })
      .replace(/\[N(\d+)(?:\s*[,;]\s*N?(\d+))*\]/g, (whole) => {
        const labels = [...whole.matchAll(/\d+/g)].flatMap((m) => {
          const n = normByN.get(Number(m[0]));
          if (!n) return [];
          citedNorms.add(n.n);
          return [`**${normLabel(n)}**`];
        });
        return labels.join(", ");
      });
  for (const e of edits) {
    if (e.start < pos) continue;
    out += rewriteMarkers(text.slice(pos, e.start), pos);
    out += e.replacement;
    pos = e.end;
  }
  out += rewriteMarkers(text.slice(pos), pos);
  out = out
    .replace(/\[(?:C|N)\d+[^\]]*\]/g, "") // markers of unknown sources
    // "- **ст. 39 Закон …** — ст. 39 Закона …: о чём норма" -> the model repeated the label the code already printed
    .replace(/^((?:[-*]|\d+\.)\s+\*\*[^*\n]+\*\*) [—–-] (?:(?:пп?|ч)\. [\d.,\s]+)*ст\. [\d.]+[^:\n—]{0,100}: /gm, "$1 — ")
    .replace(/\(\s*\)/g, "")
    .replace(/\(\(([^()]*)\)\)/g, "($1)")
    .replace(/[ \t]+([,.;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const numbered = numberFootnotes(out);
  return { text: numbered.text, quotes: check, citedCases, citedNorms, decisionIds: numbered.decisionIds };
}

const CITE_OPEN = "\u0001";
const CITE_CLOSE = "\u0002";
const cite = (decisionId: string, o: number, l: number) => `${CITE_OPEN}${decisionId}|${o}|${l}${CITE_CLOSE}`;
const CITE = new RegExp(`${CITE_OPEN}([^|${CITE_CLOSE}]+)\\|(\\d+)\\|(\\d+)${CITE_CLOSE}`, "g");
const SENTENCE_END = /[.!?…]["»)\]]*\s/;

/**
 * Turns case references into compact numbered footnotes "[n](/cases/…)": one number per decision (in order of
 * first appearance), a decision is cited once per sentence (once per list item), at most MAX_FOOTNOTES per sentence.
 */
export function numberFootnotes(text: string): { text: string; decisionIds: string[] } {
  const numberOf = new Map<string, number>();
  const decisionIds: string[] = [];
  let out = "";
  let pos = 0;
  let seen = new Set<string>();
  let lineStart = 0;
  let inList = false;
  for (const m of text.matchAll(CITE)) {
    const gap = text.slice(pos, m.index);
    out += gap;
    // sentence / line boundary between the previous reference and this one resets the per-sentence state
    const nl = gap.lastIndexOf("\n");
    if (nl >= 0) {
      seen = new Set();
      lineStart = pos + nl + 1;
      inList = /^\s*(?:[-*]|\d+\.)\s/.test(text.slice(lineStart, lineStart + 8));
    } else if (!inList && SENTENCE_END.test(gap)) seen = new Set();
    pos = m.index + m[0].length;
    const id = m[1]!;
    if (seen.has(id) || seen.size >= MAX_FOOTNOTES) {
      // keep the separator spacing tidy: drop the reference and one preceding space
      out = out.replace(/ $/, "");
      continue;
    }
    seen.add(id);
    let n = numberOf.get(id);
    if (!n) {
      n = decisionIds.push(id);
      numberOf.set(id, n);
    }
    out += `[${n}](${caseHref({ decisionId: id }, Number(m[2]), Number(m[3]))})`;
  }
  out += text.slice(pos);
  out = out
    .replace(/\]\(([^)]*)\)(?=\[\d+\]\()/g, "]($1) ")
    .replace(/\((\[\d+\]\([^)]*\)(?: \[\d+\]\([^)]*\))*)\)/g, "$1"); // "([1](…))" -> "[1](…)"
  return { text: out, decisionIds };
}

/** Raw text for display while streaming: markers hidden. */
export const stripMarkers = (s: string) => s.replace(/\s?\[(?:C|N)\d+(?:\s*[,;]\s*[CN]?\d+)*\]?/g, "");
