/**
 * HTML of one edition from actual.pravo.gov.ru -> plain-text lines that parse-act.ts understands.
 * Paragraph classes of the portal's text (checked on ГК, ТК, ЖК, 214-ФЗ, 218-ФЗ, ЗоЗПП):
 *   H  article / chapter / paragraph headings        T  title blocks ("Раздел I", "ЧАСТЬ ПЕРВАЯ")
 *   A  comments "(Особенности применения ...)", "(О несоответствии Конституции ...)"
 *   C  "(В редакции ...)" / "(С учетом ...)" lists    I  adoption data and "(Наименование в редакции ...)"
 *   P  "(Дополнение статьей ...)" amendment notes     N  footnotes      Y  signature      Z  act title
 *   (no class) the law text itself.
 * Superscripts (<span class="W9">1</span>) carry the dot of numbers like "статья 317.1" and "пункт 3.1".
 */
import { load } from "cheerio";
import { APPENDIX_RE, ARTICLE_NUMBER, ARTICLE_RE, DIVISION_RE } from "./format-mapping";

const DROPPED_CLASSES = new Set(["A", "C", "I", "N", "P", "Y", "Z"]);
const REPEALED_NOTE_RE = /^\((?:Статья|Часть|Пункт|Подпункт|Параграф|Глава)?\s*(?:утратил[аио]?|утратили)\s+силу[^)]*\)$/i;
const REPEALED_ROW_RE = /^(\d+(?:\.\d+)*[.)])\s*\([^()]*утратил[аио]?\s+силу[^()]*\)$/i;
/** "(Наименование в редакции Федерального закона ...)" under the heading of an article, in the class of headings. */
const HEADING_NOTE_RE = /^\(.*\)$/;
/** Laws without article names print the text next to the number: "Статья 5. Со дня введения в действие ...". */
const INLINE_ARTICLE_RE = new RegExp(String.raw`^(Статья\s+${ARTICLE_NUMBER}\.)\s+(\S.*)$`);
const SUPERSCRIPT_CLASS = "W9";

export function pravoHtmlToLines(html: string): string[] {
  const $ = load(html);
  $("script,style,head").remove();
  // "317<sup>1</sup>" -> "317.1"
  $(`span.${SUPERSCRIPT_CLASS}, sup`).each((_, el) => {
    const t = $(el).text().trim();
    $(el).replaceWith(t ? `.${t}` : "");
  });
  const lines: string[] = [];
  $("body p").each((_, el) => {
    const cls = $(el).attr("class") ?? "";
    // The portal separates paragraphs with <p>; a <br> inside one is a soft break of the same paragraph.
    const text = $(el).text().replace(/[\u00a0\u2009\u200b]/g, " ").replace(/\s+/g, " ").trim();
    if (!text) return;
    if (REPEALED_NOTE_RE.test(text)) {
      // "Статья 91." + "(Статья утратила силу - ...)" (any paragraph class): the article stays, "repealed" is its text.
      if (ARTICLE_RE.test(lines.at(-1) ?? "")) lines.push("Утратила силу.");
      return;
    }
    if (DROPPED_CLASSES.has(cls)) return;
    // "12) (Пункт утратил силу - ...)": keep the numbered row, with "repealed" as its text.
    const repealedRow = REPEALED_ROW_RE.exec(text);
    if (repealedRow) {
      lines.push(`${repealedRow[1]} Утратил силу.`);
      return;
    }
    if (cls === "H" || cls === "T") {
      if (HEADING_NOTE_RE.test(text)) return;
      if (ARTICLE_RE.test(text)) lines.push(text);
      else lines.push(DIVISION_RE.test(text) ? text : `§ ${text}`); // sub-headings ("1. Общие положения") must not read as parts
      return;
    }
    const inline = INLINE_ARTICLE_RE.exec(text);
    if (inline) {
      lines.push(inline[1]!, inline[2]!);
      return;
    }
    // An appendix starts the part of the document that is not articles: stop the current article.
    lines.push(APPENDIX_RE.test(text) ? `§ ${text}` : text);
  });
  return lines;
}
