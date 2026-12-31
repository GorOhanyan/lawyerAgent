import type { ChunkSpan } from "./types";

const DEFAULT_MAX = 1200;
const DEFAULT_OVERLAP = 150;

/**
 * Deterministic chunking with exact offsets: `text.slice(startOffset, endOffset) === chunk.text`.
 * Chunks end on a paragraph / sentence / word boundary when one exists in the second half of the window.
 * Consecutive chunks overlap by up to `overlap` chars (never leaving holes); every char is covered.
 */
export function chunkText(text: string, opts: { maxChars?: number; overlap?: number } = {}): ChunkSpan[] {
  const maxChars = Math.max(50, Math.floor(opts.maxChars ?? DEFAULT_MAX));
  const overlap = Math.min(Math.max(0, Math.floor(opts.overlap ?? DEFAULT_OVERLAP)), Math.floor(maxChars / 2));
  const out: ChunkSpan[] = [];
  if (text.length === 0) return out;
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) end = findBreak(text, start, end);
    out.push({ ord: out.length, startOffset: start, endOffset: end, text: text.slice(start, end) });
    if (end >= text.length) break;
    let next = Math.max(end - overlap, start + 1);
    // start the next chunk on a word boundary (not mid-word) when possible
    const sp = text.indexOf(" ", next);
    if (overlap > 0 && sp !== -1 && sp < end) next = sp + 1;
    start = next;
  }
  return out;
}

function findBreak(text: string, start: number, end: number): number {
  const min = start + Math.floor((end - start) / 2);
  const window = text.slice(min, end);
  const para = window.lastIndexOf("\n\n");
  if (para !== -1) return min + para + 2;
  const nl = window.lastIndexOf("\n");
  if (nl !== -1) return min + nl + 1;
  const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("; "), window.lastIndexOf("? "), window.lastIndexOf("! "));
  if (sentence !== -1) return min + sentence + 2;
  const sp = window.lastIndexOf(" ");
  if (sp !== -1) return min + sp + 1;
  return end;
}
