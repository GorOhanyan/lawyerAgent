/**
 * Deterministic filter of non-civil decisions in the sudact archive (no LLM): administrative offences (КоАП),
 * criminal cases and administrative court cases (КАС) are not civil practice and must not reach the corpus.
 * Conservative: the decision is dropped only on a clear sign, from sudact's own metadata (category, document type,
 * the number in the title) and, when sudact gave no usable category, the head of the text. Anything unclear is kept.
 * Dropped decisions stay in the archive; they are only counted with the reason.
 */
export type NonCivilReason = "criminal" | "koap" | "kas";

export interface FilterInput {
  /** sudact category: "Гражданское", "Уголовное", "Административное", "Административные правонарушения", ... */
  category?: string;
  docType?: string;
  /** Page title, e.g. "Решение № 30-2-731/2026 от 29 апреля 2026 г." (keeps the original, unnormalised number). */
  title?: string;
}

const CIVIL = /^гражданское$/i;
const MIXED = /^гражданские и административные$/i;

/** First case number of the title as printed by the court ("Решение № 2А-83/2026 ..." -> "2А-83/2026"). */
export function titleCaseNumber(title: string | undefined): string {
  return /№\s*(\S+)/.exec(title ?? "")?.[1] ?? "";
}

/** Case-number kind by its leading part: КАС "2а-", "33а-", "3а-" ...; КоАП "5-", "12-"; criminal "1-", "22-". */
function numberReason(num: string): NonCivilReason | undefined {
  const m = /^(\d+)([а-яa-z]*)-/i.exec(num.toLowerCase());
  if (!m) return undefined;
  const [, n, suffix] = m;
  if (suffix === "а" || suffix === "a") return "kas";
  if (suffix) return undefined; // "33ап-" and the like: not decided by the number
  if (n === "5" || n === "12") return "koap";
  if (n === "1" || n === "22") return "criminal";
  return undefined;
}

/** `\b` and `\w` know Latin letters only, so the boundaries around Cyrillic words are written with `\p{L}`. */
function headReason(head: string): NonCivilReason | undefined {
  const h = head.slice(0, 600);
  if (/приговор|подсудим|обвиняем\p{L}+ в совершении|(?<!\p{L})УК РФ(?!\p{L})/iu.test(h)) return "criminal";
  if (/об административном правонарушении|(?<!\p{L})КоАП РФ(?!\p{L})|дело об административных правонарушениях/iu.test(h)) return "koap";
  if (/административн\p{L}+ исков\p{L}+ заявлени|(?<!\p{L})КАС РФ(?!\p{L})|Кодекс\p{L}* административного судопроизводства/iu.test(h)) return "kas";
  return undefined;
}

/** Whether sudact's category is one of the known ones (so that the text head is not needed to decide). */
export function categoryIsKnown(category: string | undefined): boolean {
  return !!category && (CIVIL.test(category) || MIXED.test(category) || /^(?:уголовное|административное|административные правонарушения)$/i.test(category));
}

/**
 * Reason to drop the decision, or undefined for civil/unclear ones. `head` (start of the text) is consulted only
 * when the category is unknown (sudact sometimes fills it with a claim subject instead).
 */
export function nonCivilReason(meta: FilterInput, head?: string): NonCivilReason | undefined {
  const cat = (meta.category ?? "").trim().toLowerCase();
  const num = titleCaseNumber(meta.title);
  const byNumber = numberReason(num);
  if (/^приговор$/i.test(meta.docType ?? "")) return "criminal";
  if (cat === "уголовное") return "criminal";
  if (cat === "административные правонарушения") return byNumber === "criminal" ? "criminal" : "koap";
  if (cat === "административное") {
    // КАС cases and appeals from КоАП reviews (12-, 21-, 30-) share the label
    return byNumber === "koap" || /^(?:12|21|30)-/.test(num) ? "koap" : "kas";
  }
  if (MIXED.test(cat)) return byNumber === "kas" ? "kas" : undefined;
  if (CIVIL.test(cat)) return undefined; // sudact's civil label wins over odd numbers (e.g. 02а- of the first instance in a civil appeal)
  // unknown category: the number, then the head of the text
  return byNumber ?? (head ? headReason(head) : undefined);
}
