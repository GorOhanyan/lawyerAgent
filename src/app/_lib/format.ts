/** Pure display helpers (safe for client components): Russian dates, plurals, period parsing. */

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

/** 2026-04-30 -> 30.04.2026; anything else is returned as is. */
export function ruDate(isoDate: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate ?? "");
  return m ? `${m[3]}.${m[2]}.${m[1]}` : (isoDate ?? "");
}

/** 2026-04-30 -> 30 апреля 2026 */
export function ruDateLong(isoDate: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate ?? "");
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : (isoDate ?? "");
}

/** Accepts 30.04.2026, 30.04.26 or 2026-04-30; returns ISO or null when the date is not real. */
export function parseRuDate(input: string | null | undefined): string | null {
  const s = (input ?? "").trim();
  let y: number, mo: number, d: number;
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/.exec(s);
  if (m) {
    d = Number(m[1]);
    mo = Number(m[2]);
    y = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  } else if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) {
    y = Number(m[1]);
    mo = Number(m[2]);
    d = Number(m[3]);
  } else return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/** plural(5, ["решение", "решения", "решений"]) -> "решений" */
export function plural(n: number, forms: readonly [string, string, string]): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b === 1) return forms[0];
  if (b >= 2 && b <= 4) return forms[1];
  return forms[2];
}

export const nf = (n: number): string => n.toLocaleString("ru-RU");

/** «с 20.04.2026 по 22.06.2026», «с 20.04.2026», «по …», or null for no period. */
export function periodText(from: string | null | undefined, to: string | null | undefined): string | null {
  if (from && to) return `${ruDate(from)} – ${ruDate(to)}`;
  if (from) return `с ${ruDate(from)}`;
  if (to) return `по ${ruDate(to)}`;
  return null;
}

export interface DocSegment {
  text: string;
  mark: boolean;
}

/**
 * Splits a decision text into paragraphs (one per non-empty source line) without changing a character; the
 * [markFrom, markTo) range is flagged even when it spans several paragraphs.
 */
export function docParagraphs(text: string, markFrom?: number, markTo?: number): { start: number; parts: DocSegment[] }[] {
  const hasMark = markFrom !== undefined && markTo !== undefined && markTo > markFrom;
  const out: { start: number; parts: DocSegment[] }[] = [];
  for (const m of text.matchAll(/[^\n]+/g)) {
    if (!m[0].trim()) continue;
    const start = m.index;
    const end = start + m[0].length;
    const parts: DocSegment[] = [];
    if (hasMark && markFrom! < end && markTo! > start) {
      const a = Math.max(start, markFrom!);
      const b = Math.min(end, markTo!);
      if (a > start) parts.push({ text: text.slice(start, a), mark: false });
      parts.push({ text: text.slice(a, b), mark: true });
      if (b < end) parts.push({ text: text.slice(b, end), mark: false });
    } else parts.push({ text: m[0], mark: false });
    out.push({ start, parts });
  }
  return out;
}
