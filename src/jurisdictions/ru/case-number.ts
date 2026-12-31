import type { CaseNumberFormat } from "@/plugins/registry";

/**
 * Courts of general jurisdiction: 2-1234/2023, 02-0113/2025 (Moscow), 33АП-1234/2026, 8Г-1234/2023, and with the index
 * of a judicial site or section (up to three digits) 2-1-85/2026, 33-3-3947/2026, 2-109-34/2025. Some sources double
 * the dash: 2--50/2026.
 * Never starts in the middle of a longer token: "1-85/2026" is not a number inside "2-1-85/2026".
 */
const GENERAL = "(?<![\\dА-ЯЁ-])\\d{1,2}[А-Яа-яЁё]{0,3}-{1,2}(?:\\d{1,3}[А-Яа-яЁё]{0,3}-{1,2}){0,2}\\d+/\\d{4}";
/** Arbitration courts: А40-12345/2023 (the prefix is the court, so the number is unique in the country). */
const ARBITRATION = "[АA]\\d{2}-\\d+/\\d{4}";

const squash = (s: string) => s.replace(/\s+/g, "").replace(/-{2,}/g, "-");

export const caseNumber: CaseNumberFormat = {
  patterns: [GENERAL, ARBITRATION],
  /** "02-0113/2025" and "2-113/2025" are the same number. */
  normalize(raw) {
    const s = squash(raw).replace(/^A/i, "А").toUpperCase();
    if (!/^(?:\d+[А-ЯЁ]*-)+\d+\/\d+$/.test(s)) return s;
    return s.replace(/(^|-)0+(?=\d)/g, "$1");
  },
  recover(stored, ...sources) {
    const base = squash(stored);
    let best = base;
    for (const source of sources) {
      for (const m of source?.matchAll(new RegExp(GENERAL, "g")) ?? []) {
        const printed = squash(m[0]);
        if (printed.length > best.length && printed.toLowerCase().endsWith(`-${base.toLowerCase()}`)) best = printed;
      }
    }
    return best;
  },
  uniqueAcrossCourts: (normalized) => /^А\d{2}-/.test(normalized),
  example: "33-1234/2023",
};
