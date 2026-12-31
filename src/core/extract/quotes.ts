/**
 * Quote verification. The model only proposes quote text; offsets are found and checked by code,
 * never trusted from the model: a quote is accepted iff it is a verbatim slice of decisions.text.
 */

export interface LocatedQuote {
  /** Exactly `text.slice(start, end)`. */
  quote: string;
  start: number;
  end: number;
}

/** Quotes shorter than this (non-space chars) are too ambiguous to count as evidence. */
export const MIN_QUOTE_CHARS = 8;

/** The rule from AGENTS.md: decisions.text.slice(offset, offset + quote.length) === quote. */
export function verifyQuote(text: string, quote: string, start: number, end?: number): boolean {
  const to = end ?? start + quote.length;
  return quote.length > 0 && to - start === quote.length && text.slice(start, to) === quote;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Finds `quote` in `text`. Exact match first; failing that, a match that differs only in whitespace
 * runs (models often re-wrap lines) — the returned quote is then the real slice, so it is verbatim
 * by construction. Anything else (changed words, case, punctuation) is rejected.
 * With several occurrences the one closest to `hint` wins (first one without a hint).
 */
export function locateQuote(text: string, quote: string, hint?: number): LocatedQuote | null {
  const q = quote.trim();
  if (q.replace(/\s+/g, "").length < MIN_QUOTE_CHARS) return null;

  const starts: number[] = [];
  const exact = (needle: string) => {
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) starts.push(i);
  };
  exact(q);
  const ends = starts.map((s) => s + q.length);

  if (starts.length === 0) {
    const re = new RegExp(q.split(/\s+/).map(escapeRegExp).join("\\s+"), "gu");
    for (const m of text.matchAll(re)) {
      starts.push(m.index);
      ends.push(m.index + m[0].length);
    }
  }
  if (starts.length === 0) return null;

  let best = 0;
  if (hint !== undefined) {
    for (let i = 1; i < starts.length; i++) {
      if (Math.abs(starts[i]! - hint) < Math.abs(starts[best]! - hint)) best = i;
    }
  }
  const start = starts[best]!;
  const end = ends[best]!;
  return { quote: text.slice(start, end), start, end };
}
