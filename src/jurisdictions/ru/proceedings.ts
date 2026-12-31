import type { ProceedingsClassifier, ProceedingType } from "@/plugins/registry";
import { caseNumber as format } from "./case-number";

const CRIMINAL = new Set(["1", "10", "22", "55", "77"]);
const ADMINISTRATIVE = new Set(["5", "7", "12"]);

function byNumber(num: string): ProceedingType {
  const m = /^(\d{1,2})([А-Яа-яЁё]*)-/.exec(num);
  if (!m) return "civil";
  const digits = String(Number(m[1]));
  const letters = m[2]!.toUpperCase();
  if (letters === "А") return "administrative"; // КАС: 2а, 3а, 33а, 9а, 11а ...
  if (letters === "М" && digits === "1") return "criminal"; // 1м (мировой судья, уголовное)
  if (letters) return "civil"; // 8Г, 88Г ...
  if (CRIMINAL.has(digits)) return "criminal";
  if (ADMINISTRATIVE.has(digits)) return "administrative";
  return "civil";
}

function byCategory(category?: string): ProceedingType | null {
  if (!category || /гражданск/i.test(category)) return null;
  if (/уголовн/i.test(category)) return "criminal";
  if (/административн/i.test(category)) return "administrative";
  return null;
}

export const proceedings: ProceedingsClassifier = {
  classify({ caseNumber, title, textHead, category }) {
    // the first segment decides the type, and it is the one a truncated number has lost
    const full = format.recover!(caseNumber, title, textHead);
    return { type: byCategory(category) ?? byNumber(full), caseNumber: full };
  },
  allowed(domain) {
    return domain.startsWith("civil/") ? ["civil"] : null;
  },
};
