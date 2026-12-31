/**
 * THE one place that encodes our assumptions about К+ / Гарант / pravo.gov.ru export formats.
 * No real sample was available when this was written: every regex and
 * priority list below is a guess to be corrected against a real export. Parsers import only from here.
 */

export type ExportFlavor = "consultant" | "garant" | "generic";

/** Lines that are export chrome, not law text. Matched against a whole trimmed line. */
export const NOISE_LINE_PATTERNS: Record<ExportFlavor, RegExp[]> = {
  consultant: [
    /^Документ предоставлен.*$/i,
    /^(?:www\.)?consultant\.ru$/i,
    /^Дата сохранения:.*$/i,
    /^КонсультантПлюс$/i,
    /^Страница \d+ из \d+$/i,
  ],
  garant: [/^Система ГАРАНТ.*$/i, /^(?:www\.)?garant\.ru$/i, /^ГАРАНТ:.*$/i, /^Дата сохранения:.*$/i, /^Страница \d+ из \d+$/i],
  generic: [/^Дата сохранения:.*$/i, /^Страница \d+ из \d+$/i],
};

/** Structural markers of a Russian legal text (identical in К+ and Гарант exports as far as we assume). */
/**
 * "26", "39.20" and, for articles inserted between those, "123.16-1", "341.1-4": the hyphenated index is a part of the
 * number. In "123.16-123.18" it is a range, not an index. Exports may print the hyphen as U+2010 / U+2011.
 */
export const ARTICLE_NUMBER = String.raw`\d+(?:\.\d+)*(?:[-\u2010\u2011]\d+(?![\d.]*\d))?`;
export const ARTICLE_RE = new RegExp(String.raw`^Статья\s+(${ARTICLE_NUMBER})\s*[.:]?\s*(.*)$`, "i");
/**
 * Chapter/section headings: they end the current article and are not provisions themselves. A paragraph of an article
 * may start with the same words ("Раздел земельного участка осуществляется ...", "Глава 26 настоящего Кодекса ..."),
 * so a heading needs a number followed by a period, by nothing, or by a name that does not end like a sentence.
 */
const DIVISION_NUMBER = String.raw`(?:\d+(?:\.\d+)*|[IVXLC]+(?:\.\d+)*|[Пп]ерв(?:ый|ая)|[Вв]тор(?:ой|ая)|[Тт]рет(?:ий|ья)|[Чч]етв[её]рт(?:ый|ая)|[Пп]ят(?:ый|ая)|ПЕРВ(?:ЫЙ|АЯ)|ВТОР(?:ОЙ|АЯ)|ТРЕТ(?:ИЙ|ЬЯ)|ЧЕТВ[ЕЁ]РТ(?:ЫЙ|АЯ)|ПЯТ(?:ЫЙ|АЯ))`;
export const DIVISION_RE = new RegExp(
  String.raw`^(?:§|(?:Глава|ГЛАВА|Раздел|РАЗДЕЛ|Подраздел|ПОДРАЗДЕЛ|Часть(?=\s+[А-Яа-я])|ЧАСТЬ(?=\s+[А-Яа-я]))\s+${DIVISION_NUMBER}(?:\.(?:\s|$)|\s*$|\s+(?=[«"(А-ЯЁ]).*[^.;:,]$))`,
);
/** Heading of an appendix ("Приложение № 1", "Приложение к Федеральному закону"), not a sentence about one. */
export const APPENDIX_RE = /^Приложени[ея](?:\s*(?:№|N)?\s*\d+)?(?:\s+к\s.*[^.;:,])?$/i;
/** "1. text", "1.1. text" — a part of an article (or a point of a plenum resolution). */
export const PART_RE = /^(\d+(?:\.\d+)*)\.\s+(\S.*)$/;
/** "1) text" — an item (пункт) of a part. */
export const ITEM_RE = /^(\d+(?:\.\d+)*)\)\s+(\S.*)$/;

/**
 * Editorial notes ("(в ред. Федерального закона от ... N ...)", "(п. 3 введен ...)") are stripped from the
 * END of a paragraph so that a changed note alone does not create a new revision.
 */
export const EDITORIAL_NOTE_RE =
  /\s*\((?=[^()]*(?:в ред\.|в редакции|введен|введена|введено|введены|утратил|утратила|утратило|исключен|исключена|исключено|см\. текст в предыдущей редакции|абзац .* введен))[^()]*\)\s*$/i;

/** Edition date candidates in the header, highest priority first; capture group 1 = dd.mm.yyyy. */
export const EDITION_DATE_PATTERNS: RegExp[] = [
  /вступ(?:\.|ивш[а-яё]+)?\s+в\s+силу\s+с\s+(\d{2}\.\d{2}\.\d{4})/i,
  /\(ред\.\s*от\s+(\d{2}\.\d{2}\.\d{4})/i,
  /Редакция\s+от\s+(\d{2}\.\d{2}\.\d{4})/i,
];
/** Explicit edition date in a file name, e.g. "218-fz@2021-12-30.rtf" (overrides the header). */
export const FILENAME_EDITION_RE = /@(\d{4}-\d{2}-\d{2})(?=\.[a-z0-9]+$|[._-])/i;
export const SAVE_DATE_RE = /Дата сохранения:\s*(\d{2}\.\d{2}\.\d{4})/i;

export const ACT_NUMBER_RE = /(?:^|\s)(?:N|№)\s*([\p{L}\p{N}][\p{L}\p{N}\-/.]*)/u;
const MONTHS: Record<string, string> = {
  января: "01", февраля: "02", марта: "03", апреля: "04", мая: "05", июня: "06",
  июля: "07", августа: "08", сентября: "09", октября: "10", ноября: "11", декабря: "12",
};
/** Adoption date: "от 13.07.2015" or "от 30 ноября 1994 г(ода)". Returns ISO date or undefined. */
export function parseAdoptionDate(header: string): string | undefined {
  const num = /(?<![\p{L}\p{N}])от\s+(\d{2})\.(\d{2})\.(\d{4})/iu.exec(header);
  if (num) return `${num[3]}-${num[2]}-${num[1]}`;
  const word = /(?<![\p{L}\p{N}])от\s+(\d{1,2})\s+([а-я]+)\s+(\d{4})/iu.exec(header);
  const month = word ? MONTHS[word[2]!.toLowerCase()] : undefined;
  if (word && month) return `${word[3]}-${month}-${word[1]!.padStart(2, "0")}`;
  return undefined;
}
export function ruDateToIso(d: string): string {
  const [dd, mm, yyyy] = d.split(".");
  return `${yyyy}-${mm}-${dd}`;
}

/** Act kind by the first header line. */
export const KIND_RULES: Array<{ re: RegExp; kind: string }> = [
  { re: /кодекс/i, kind: "code" },
  { re: /постановление\s+пленума/i, kind: "plenum" },
  { re: /обзор/i, kind: "review" },
  { re: /(федеральный\s+(?:конституционный\s+)?закон|^закон(?![\p{L}]))/iu, kind: "law" },
  { re: /(указ|постановление|распоряжение|приказ)/i, kind: "decree" },
];

/** Short names used in citations ("ст. 26 ЗК РФ"). Lower-case title prefix -> short title. */
export const SHORT_TITLES: Array<{ re: RegExp; short: string }> = [
  { re: /гражданский кодекс/i, short: "ГК РФ" },
  { re: /земельный кодекс/i, short: "ЗК РФ" },
  { re: /жилищный кодекс/i, short: "ЖК РФ" },
  { re: /гражданский процессуальный кодекс/i, short: "ГПК РФ" },
  { re: /арбитражный процессуальный кодекс/i, short: "АПК РФ" },
  { re: /градостроительный кодекс/i, short: "ГрК РФ" },
  { re: /налоговый кодекс/i, short: "НК РФ" },
  { re: /трудовой кодекс/i, short: "ТК РФ" },
  { re: /семейный кодекс/i, short: "СК РФ" },
  { re: /о защите прав потребителей/i, short: "Закон о защите прав потребителей" },
];

/** Provision paths/labels. Path: "art:26/part:1/item:32"; label: "п. 32 ч. 1 ст. 26". */
export function articlePath(n: string) { return `art:${n}`; }
export function partPath(art: string, n: string) { return `art:${art}/part:${n}`; }
export function itemPath(art: string, part: string | null, n: string) {
  return part ? `art:${art}/part:${part}/item:${n}` : `art:${art}/item:${n}`;
}
export function articleLabel(n: string) { return `ст. ${n}`; }
export function partLabel(art: string, n: string) { return `ч. ${n} ст. ${art}`; }
export function itemLabel(art: string, part: string | null, n: string) {
  return part ? `п. ${n} ч. ${part} ст. ${art}` : `п. ${n} ст. ${art}`;
}
/** Acts without "Статья" structure (plenum resolutions): numbered points. */
export function pointPath(n: string) { return `item:${n}`; }
export function pointLabel(n: string) { return `п. ${n}`; }
