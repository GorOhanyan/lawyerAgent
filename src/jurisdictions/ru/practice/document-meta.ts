/**
 * Header parsing for Russian court decisions: court, doc type, date, case number, instance.
 * Works on the first lines of the (already cleaned) plain text; every field is best-effort and
 * anything missing is reported by the caller. Heuristics live here only.
 *
 * An act quotes other acts (an appeal names the judgment under appeal), so its court and date are read from its own
 * header only. When the header does not give them, they stay empty: a missing value is better than someone else's.
 */
import type { CourtLevel } from "@/plugins/registry";
import type { InstanceLevel } from "@/core/types";
import { manifest } from "../manifest";

export interface DecisionMeta {
  court?: string;
  courtCode?: string;
  docType?: string;
  decisionDate?: string; // ISO yyyy-mm-dd
  caseNumber?: string;
  relatedCaseNumbers: string[];
  instance?: InstanceLevel;
}

const HEADER_CHARS = 2500;

const MONTHS: Record<string, number> = {
  января: 1, февраля: 2, марта: 3, апреля: 4, мая: 5, июня: 6,
  июля: 7, августа: 8, сентября: 9, октября: 10, ноября: 11, декабря: 12,
};

function iso(y: number, m: number, d: number): string | undefined {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return undefined;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return undefined;
  return dt.toISOString().slice(0, 10);
}

const DATE_SRC = String.raw`(\d{4})-(\d{2})-(\d{2})|(\d{1,2})\.(\d{1,2})\.(\d{4})|[«"]?(\d{1,2})[»"]?\s*([а-яё]+)\s*(\d{4})`;
const dates = (s: string) => s.matchAll(new RegExp(DATE_SRC, "gi"));

function isoOf(m: RegExpMatchArray): string | undefined {
  if (m[1]) return iso(+m[1], +m[2]!, +m[3]!);
  if (m[4]) return iso(+m[6]!, +m[5]!, +m[4]);
  const month = MONTHS[m[8]!.toLowerCase()];
  return month ? iso(+m[9]!, month, +m[7]!) : undefined;
}

/** First valid date in `s`: yyyy-mm-dd, dd.mm.yyyy or «d» месяца yyyy [г./года]. */
export function findDate(s: string): string | undefined {
  for (const m of dates(s)) {
    const r = isoOf(m);
    if (r) return r;
  }
  return undefined;
}

/**
 * Where the header of an act ends: from here on it tells about the claim and quotes other acts
 * ("... по апелляционной жалобе на решение ... от ..."). "Рассмотрев" does not end it: an appeal often prints its own
 * date inside that sentence.
 */
const NARRATIVE_RE =
  /(?<![а-яё])(?:у ?с ?т ?а ?н ?о ?в ?и ?л[аи]?(?![а-яё])|(?:по|на)\s+(?:апелляционн|кассационн|частн|надзорн)[а-яё]*\s+(?:жалоб|представлени)|на\s+(?:заочное\s+)?(?:решение|определение|постановление|приговор)(?![а-яё])|по\s+(?:иску|исковому|заявлению|жалобе)(?![а-яё]))/i;

/** A line right under the heading that names the matter ("по жалобе на постановление ..."): the date follows it. */
const SUBTITLE_RE = /((?:^|\n)[ \t]*(?:[а-яё]+ое )?(?:р ?е ?ш ?е ?н ?и ?е|о ?п ?р ?е ?д ?е ?л ?е ?н ?и ?е|п ?о ?с ?т ?а ?н ?о ?в ?л ?е ?н ?и ?е)[ \t]*\n\s*)(по [^\n]*)/i;

/** A caption above the act that names the claim ("Дело № … по иску …"): the story does not begin there yet. */
const CAPTION_RE = /^((?:[^\n]*\n){0,3}?[ \t]*(?:[а-яё]+ое[ \t]+)?дело[ \t]*(?:№|N)[^\n]*?(?<![а-яё]))(по[ \t]+(?:иску|исковому|заявлению)(?![а-яё])[^\n]*)/i;

function actHeader(head: string): string {
  // a subtitle or caption is blanked, not cut out: the courts and dates it names are not the act's own
  const blank = (_: string, before: string, matter: string) => before + " ".repeat(matter.length);
  const text = head.replace(CAPTION_RE, blank).replace(SUBTITLE_RE, blank);
  const end = NARRATIVE_RE.exec(text)?.index;
  return end === undefined ? text : text.slice(0, end);
}

/** The days the operative part was announced and the full text written out: both are printed next to the date. */
const ANNOUNCED_RE = /резолютивн|оглашен|объявлен/i;
const WRITTEN_RE = /изготовл|составл|мотивирован|окончательной форме|полном объ/i;
const ARBITRATION_RE = /арбитражн[а-яё]*\s+(?:апелляционн[а-яё]*\s+)?суд/i;

/** The line of a date; a label left alone on the previous line ("... изготовлено") belongs to it. */
function dateLine(before: string): string {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if (line.trim()) return line;
  const prev = before.trimEnd();
  const label = prev.slice(prev.lastIndexOf("\n") + 1);
  return /(?:объявлен|оглашен|изготовлен|составлен)[а-яё]*\s*[:–—-]?$/i.test(label) ? label : line;
}

/**
 * The date of the act as its header gives it. A date on its own wins. Without one, a court of general jurisdiction
 * dates the act by the announcement of its operative part, an arbitration court by the full text (art. 176 АПК РФ).
 * Never taken: dates of cited acts ("от", "с", "на", "до" before them, unless "от" opens its own line), the day the
 * court received the case, references to the first instance and birth dates.
 */
function ownDate(header: string, wordsOnly = false): string | undefined {
  let announced: string | undefined;
  let written: string | undefined;
  for (const m of dates(header)) {
    if (wordsOnly && !m[8]) continue;
    const before = header.slice(0, m.index);
    const line = dateLine(before);
    if (/(?<![а-яё])(?:от|с|на|до)\s*$/i.test(before.slice(-6)) && !/^\s*от\s*$/i.test(line)) continue;
    if (/инстанци|поступ|зарегистрир/i.test(line)) continue;
    // "1975 года рождения", "1975 г.р." - but "2025 г. р.п. Знаменка" is a settlement
    if (/^\s*(?:(?:года|г\.)?\s*рождения|г\.\s?р\.(?!\s?п\.)|г\/р)/i.test(header.slice(m.index + m[0].length))) continue;
    const r = isoOf(m);
    if (!r) continue;
    if (ANNOUNCED_RE.test(line)) announced ??= r;
    else if (WRITTEN_RE.test(line)) written ??= r;
    else return r;
  }
  return ARBITRATION_RE.test(header) ? (written ?? announced) : (announced ?? written);
}

const HEADER_DATE_CHARS = 1500;

/**
 * Date of the decision as printed in the text header ("г. Хабаровск 30 апреля 2026 года"), written with the month as
 * a word. Sudact itself sometimes lists the date the reasoned decision was drawn up instead.
 */
export function findHeaderDate(text: string): string | undefined {
  return ownDate(actHeader(text.slice(0, HEADER_DATE_CHARS)), true);
}

const caseNumberSrc = manifest.caseNumber.patterns.map((p) => `(?:${p})`).join("|");

export function findCaseNumbers(s: string): string[] {
  return [...s.matchAll(new RegExp(caseNumberSrc, "g"))].map((m) => m[0]);
}

function findOwnCaseNumber(header: string): { own?: string; related: string[] } {
  const marked = new RegExp(`(?:№|N|No\\.?|дел[ау])\\s*(${caseNumberSrc})(?:\\s*\\(([^)]*)\\))?`, "i").exec(header);
  if (marked) return { own: marked[1], related: marked[2] ? findCaseNumbers(marked[2]) : [] };
  const bare = findCaseNumbers(header)[0];
  return { own: bare, related: [] };
}

const DOC_TYPE_RE = /(?<![а-яё])(заочное решение|апелляционн\S+ (?:определение|постановление)|кассационн\S+ (?:определение|постановление)|надзорн\S+ (?:определение|постановление)|решение|определение|постановление|приговор)(?![а-яё])/i;

/**
 * К+/Гарант titles name the court in the genitive ("Московского городского суда"), while the manifest
 * patterns are nominative. These rules (ordered, specific first) map both forms onto manifest court codes.
 */
const W = "[а-яё-]*";
/** "районный суд Еврейской автономной области" is a district court, not the court of the area. */
const NOT_LOCAL = `(?<!(?:районн|городск)${W} )`;
const COURT_RULES: [RegExp, string][] = [
  [new RegExp(`верховн${W} суд${W} российской федерации`, "i"), "supreme"],
  [new RegExp(`кассационн${W} суд${W} общей юрисдикции`, "i"), "cassation_general"],
  [new RegExp(`арбитражн${W} апелляционн${W} суд`, "i"), "appeal_arbitration"],
  [new RegExp(`арбитражн${W} суд${W} (?:${W} )?округа?`, "i"), "cassation_arbitration"],
  [new RegExp(`арбитражн${W} суд`, "i"), "arbitration_first"],
  [new RegExp(`(?:областн|краев|окружн)${W} суд|${NOT_LOCAL}суд${W} (?:${W} )?(?:автономн|еврейск)|апелляционн${W} суд${W} города|(?<![а-яё])(?:московск|санкт-петербургск|севастопольск)${W} городск${W} суд|верховн${W} суд${W} (?:${W} )?республик|городск${W} суд${W} (?:москвы|санкт-петербурга|севастополя)`, "i"), "appeal_general"],
  [new RegExp(`мирово${W} судь|судебн${W} участ`, "i"), "magistrate"],
  [new RegExp(`(?:районн|городск|межрайонн)${W} суд|суд${W} района имени`, "i"), "district"],
];

export function matchCourt(name: string): CourtLevel | undefined {
  const code = COURT_RULES.find(([re]) => re.test(name))?.[1];
  const byRule = manifest.courts.find((c) => c.code === code);
  if (byRule) return byRule;
  let best: { c: CourtLevel; len: number } | undefined;
  for (const c of manifest.courts) {
    for (const p of c.namePatterns ?? []) {
      const m = new RegExp(p, "i").exec(name);
      if (m && (!best || m[0].length > best.len)) best = { c, len: m[0].length };
    }
  }
  return best?.c;
}

const COURT_LINE_RE = /(суда?\s+[А-Яа-яЁё-]+\s+автономн\S*\s+(?:округа|области)|мировой судья|судебн\S+ участк\S*|[А-Яа-яЁё-]+\s+(?:районн|городск|областн|краев|арбитражн|верховн|кассационн|апелляционн)\S*\s+суд\S*|(?:районн|городск|областн|краев|арбитражн|верховн|кассационн|апелляционн)\S*\s+суд\S*)/i;

/** A К+/Гарант title: the first lines of an export, "<Тип акта> <суд> от <дата> N <номер>". */
const TITLE_LINE_RE =
  /^\s*(?:(?:Апелляционное|Кассационное|Надзорное)\s+(?:определение|постановление)|Заочное\s+решение|Решение|Определение|Постановление|Приговор)(?![а-яё])[^\n]*?(?<![а-яё])(?:от|по)(?![а-яё])[^\n]*/;
const TITLE_LINES = 5;

function findTitle(header: string): string | undefined {
  const first = header.split("\n").filter((l) => l.trim()).slice(0, TITLE_LINES);
  return first.find((l) => TITLE_LINE_RE.test(l));
}

/** The line that names the kind of the act, possibly letter-spaced ("Р Е Ш Е Н И Е"). */
const isHeading = (line: string) =>
  /^(?:заочное|апелляционное|кассационное|надзорное)?(?:решение|определение|постановление|приговор)$/i.test(line.replace(/\s+/g, ""));

const COMPOSITION_RE = /\s*,?\s*(?:в составе|при секретаре|при ведении|при помощнике|при участии|с участием|рассмотр)/i;

function findCourt(header: string, title: string | undefined, review: boolean): string | undefined {
  // К+/Гарант title: "Апелляционное определение Московского городского суда от ..."
  const inTitle = /(?:решение|определение|постановление|приговор)\s+((?:[А-ЯЁ][а-яё-]+\s+)*?(?:[А-Яа-яЁё-]+\s+)?(?:районного|городского|областного|краевого|арбитражного|верховного|апелляционного|кассационного)[^,.\n]*?суда?(?:\s+(?:города|области|края|республики|округа)\s+[А-Яа-яЁё-]+)?)\s+(?:от|по)(?![а-яё])/i.exec(title ?? "");
  if (inTitle?.[1]) return inTitle[1].replace(/\s+/g, " ").trim();
  const lines = header.split("\n").filter((l) => l.trim() && !/^\s*<данные изъяты>\s*$/.test(l)).slice(0, 40);
  const heading = lines.findIndex(isHeading);
  const found: { at: number; name: string }[] = [];
  for (const [at, line] of lines.entries()) {
    if (/^\s*именем(?![а-яё])/i.test(line) || /перв[а-яё]+\s+инстанц/i.test(line)) continue;
    // above the heading of an appeal or cassation act stands the judge whose act is under review
    if (review && at < heading && /^\s*(?:мировой\s+)?судья(?![а-яё])/i.test(line)) continue;
    // the name of the court, without the bench that often follows it in the same paragraph
    const name = [line.split(COMPOSITION_RE)[0]!, line].find((part) => part.length <= 200 && COURT_LINE_RE.test(part) && /суд|судья|участок/i.test(part));
    if (name) found.push({ at, name: name.replace(/[\s,]+$/, "").trim() });
  }
  if (!review) return found[0]?.name;
  // a review act may print the court below above its heading: take a higher court, else one named from the heading on
  const higher = found.find((f) => {
    const instance = matchCourt(f.name)?.instance;
    return instance !== undefined && instance !== "first";
  });
  return (higher ?? found.find((f) => f.at > heading))?.name;
}

/** Instance by the kind of the act, else by the level of its court. */
export function instanceFor(docType: string | undefined, level: CourtLevel | undefined): InstanceLevel | undefined {
  const t = docType?.toLowerCase() ?? "";
  if (t.startsWith("апелляц")) return "appeal";
  if (t.startsWith("кассац")) return "cassation";
  if (t.startsWith("надзор")) return "supervisory";
  return level?.instance ?? (/решение|приговор/.test(t) ? "first" : undefined);
}

export function extractDecisionMeta(text: string): DecisionMeta {
  const head = text.slice(0, HEADER_CHARS);
  const { own, related } = findOwnCaseNumber(head);
  const docType = DOC_TYPE_RE.exec(head.slice(0, 800))?.[1]?.toLowerCase();
  const header = actHeader(head);
  const title = findTitle(header);
  const court = findCourt(header, title, /^(?:апелляц|кассац|надзор)/.test(docType ?? ""));
  const level = court ? matchCourt(court) : undefined;
  const titleDate = title && /(?<![а-яё])от\s+([^\n]{0,30})/i.exec(title)?.[1];
  const decisionDate = (titleDate && findDate(titleDate)) || ownDate(header);

  const norm = (n: string) => manifest.caseNumber.normalize(n);
  const ownNorm = own ? norm(own) : undefined;
  return {
    court,
    courtCode: level?.code,
    docType,
    decisionDate,
    caseNumber: own,
    relatedCaseNumbers: [...new Set(related.filter((n) => norm(n) !== ownNorm))],
    instance: instanceFor(docType, level),
  };
}
