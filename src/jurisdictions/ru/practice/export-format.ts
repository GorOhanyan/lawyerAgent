/**
 * ASSUMED layout of КонсультантПлюс / Гарант exports (no real sample yet).
 * Everything format-specific is in this file; adjust it once a real export is available.
 *
 * Assumptions:
 *  - one court decision per file (docx / rtf / html / txt / pdf), as produced by «Сохранить в файл» in the client;
 *  - the first lines are the document title, e.g.
 *      К+:    «Апелляционное определение Московского городского суда от 12.03.2023 N 33-1234/2023 (2-777/2022)»
 *      Гарант: «Апелляционное определение Московского городского суда от 12 марта 2023 г. по делу N 33-1234/2023»
 *    where a number in parentheses after the own number is the first-instance case number;
 *  - the vendor adds boilerplate lines (watermark, save date, page footers) that are not part of the decision;
 *  - optional sidecar `<file>.meta.json` next to a file overrides parsed fields
 *    (court, courtCode, docType, decisionDate, caseNumber, instance, region, url, externalId, relatedCaseNumbers).
 */

export interface VendorProfile {
  id: "consultant" | "garant";
  name: string;
  /** Lines (whole-line match) removed from the text before offsets are computed. */
  boilerplate: RegExp[];
}

export const consultantProfile: VendorProfile = {
  id: "consultant",
  name: "КонсультантПлюс (импорт выгрузок)",
  boilerplate: [
    /^документ предоставлен\s+консультантплюс.*$/i,
    /^www\.consultant\.ru\s*$/i,
    /^дата сохранения:.*$/i,
    /^консультантплюс\s*$/i,
    /^надежная правовая поддержка\s*$/i,
    /^страница\s+\d+\s+из\s+\d+\s*$/i,
  ],
};

export const garantProfile: VendorProfile = {
  id: "garant",
  name: "Гарант (импорт выгрузок)",
  boilerplate: [
    /^система гарант\s*$/i,
    /^материал подготовлен.*$/i,
    /^www\.garant\.ru\s*$/i,
    // without "Документ" a date must follow: a wrapped line of the decision itself may start with "сохранен"
    /^(?:документ (?:сохранен|сохранён)(?![а-яё])|(?:сохранен|сохранён):?\s*\d).*$/i,
    /^стр\.?\s*\d+(?:\s*(?:из|\/)\s*\d+)?\s*$/i,
  ],
};

/** Removes vendor boilerplate lines. Pure line filter: the rest of the text is kept verbatim. */
export function stripBoilerplate(text: string, profile?: VendorProfile): string {
  if (!profile) return text;
  return text
    .split("\n")
    .filter((line) => !profile.boilerplate.some((re) => re.test(line.trim())))
    .join("\n");
}
