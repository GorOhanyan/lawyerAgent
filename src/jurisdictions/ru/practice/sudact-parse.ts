/**
 * sudact.ru markup -> data. Pure functions over HTML strings (no network), verified against live pages
 * (see fixtures in ./__fixtures__/sudact).
 *
 * Page kinds:
 *  - section  /practice/sudebnaya-praktika-po-<section>/  -> links to topics /practice/<slug>/
 *  - topic    /practice/<slug>/?page=N                     -> 10 results /regular/doc/<id>/ + pager (page-next)
 *  - document /regular/doc/<id>/                           -> h1 title, .b-justice (court, region, category),
 *             decision text between <hr class="hr-h1"> and the first ad/side block, side blocks (h3 "Суд:", ...),
 *             "Судебная практика по:" = topics of the document.
 */
import { parseDocument } from "@/core/ingest/practice/parse";
import type { InstanceLevel } from "@/core/types";
import { load } from "cheerio";
import { findCaseNumbers, findDate, findHeaderDate, matchCourt } from "./document-meta";
import { manifest } from "../manifest";

export const SUDACT_ROOT_SLUG = "sudebnaya-praktika-po-grazhdanskim-delam";

export class SudactPageError extends Error {
  constructor(
    message: string,
    readonly kind: "captcha" | "markup",
  ) {
    super(message);
    this.name = "SudactPageError";
  }
}

export interface TopicLink {
  slug: string;
  title: string;
}

export interface ResultRef {
  id: string;
  title: string;
}

/** Marker of an anti-bot page: a captcha form or the check endpoint (disallowed in robots.txt, never requested). */
export function looksLikeCaptcha(html: string): boolean {
  return /check_captcha|g-recaptcha|smartcaptcha|id="captcha|name="captcha|Подтвердите,? что вы не робот|Введите (?:код|символы) с картинки/i.test(html);
}

/** Links to topics /practice/<slug>/ on a section page (root and other sections are navigation, not topics). */
export function parseTopicLinks(html: string, exclude: Iterable<string> = []): TopicLink[] {
  const skip = new Set([SUDACT_ROOT_SLUG, ...exclude]);
  const $ = load(html);
  const out = new Map<string, TopicLink>();
  $("a[href]").each((_, a) => {
    const m = /^(?:https?:\/\/sudact\.ru)?\/practice\/([a-z0-9-]+)\/?(?:[?#].*)?$/i.exec($(a).attr("href") ?? "");
    if (!m || skip.has(m[1]!) || out.has(m[1]!)) return;
    out.set(m[1]!, { slug: m[1]!, title: $(a).text().replace(/\s+/g, " ").trim() });
  });
  return [...out.values()];
}

/** One page of a topic: decision links and whether a next page exists. */
export function parseTopicPage(html: string): { refs: ResultRef[]; hasNext: boolean; h1?: string } {
  const $ = load(html);
  if (looksLikeCaptcha(html) && $(".results").length === 0) throw new SudactPageError("captcha page instead of a topic listing", "captcha");
  const seen = new Set<string>();
  const refs: ResultRef[] = [];
  $("ul.results a[href*='/regular/doc/']").each((_, a) => {
    const m = /\/regular\/doc\/([A-Za-z0-9]+)\/?/.exec($(a).attr("href") ?? "");
    if (!m || seen.has(m[1]!)) return;
    seen.add(m[1]!);
    refs.push({ id: m[1]!, title: $(a).text().replace(/\s+/g, " ").trim() });
  });
  if (refs.length === 0 && $(".results").length === 0 && $("h1").length === 0) {
    throw new SudactPageError("unexpected topic page markup (no results list, no heading)", "markup");
  }
  return { refs, hasNext: $(".h-pager-wrap .page-next a, .page-next a").length > 0, h1: $("h1").first().text().trim() || undefined };
}

export interface SudactDoc {
  text: string;
  title: string;
  docType?: string;
  /** Case number from the title ("по делу №"), else the first one in it. */
  caseNumber?: string;
  /** Other case numbers of the dispute (header "Дело №" of the text, title numbers). */
  relatedCaseNumbers: string[];
  /** Date printed in the text header when present and consistent with sudact's, else sudact's date. */
  decisionDate?: string;
  /** Date from the sudact title, kept only when it differs from the text header date. */
  sudactDate?: string;
  court?: string;
  courtCode?: string;
  courtUrlId?: string;
  region?: string;
  category?: string;
  instance?: InstanceLevel;
  /** Topics the page itself lists under "Судебная практика по:". */
  topics: TopicLink[];
  warnings: string[];
}

const TITLE_RE = /^(.*?)(?:\s+№\s*(.*?))?\s+от\s+(\d{1,2}\s+[а-яё]+\s+\d{4})\s*г?\.?(?:\s+по делу\s+№\s*(.+?))?\s*$/i;

/** First case number of a title fragment such as "2-1711/2026 2-1711/2026~М-815/2026 М-815/2026". */
function titleNumbers(s: string): string[] {
  return [...new Set(findCaseNumbers(s.replace(/~[^\s]*/g, " ")))];
}

export function instanceOf(docType: string | undefined, courtCode: string | undefined): InstanceLevel | undefined {
  const t = docType?.toLowerCase() ?? "";
  if (t.startsWith("апелляц")) return "appeal";
  if (t.startsWith("кассац")) return "cassation";
  if (t.startsWith("надзор")) return "supervisory";
  if (/решение|приговор/.test(t)) return "first";
  const byLevel = manifest.courts.find((c) => c.code === courtCode)?.instance;
  // "Определение"/"Постановление" of a higher court is a review instance; of a district court — first instance
  return byLevel;
}

const MAX_DATE_GAP_DAYS = 60;

/** The date of a decision: the one printed in its header when present and consistent with sudact's, else sudact's. */
export function pickDecisionDate(titleDate: string | undefined, text: string): { decisionDate?: string; sudactDate?: string; warning?: string } {
  const textDate = findHeaderDate(text);
  if (!textDate || textDate === titleDate) return { decisionDate: titleDate };
  // sudact lists the date the reasoned decision was drawn up; a text date far from it is more likely a misparse
  const gapDays = titleDate ? Math.abs(Date.parse(textDate) - Date.parse(titleDate)) / 86_400_000 : 0;
  if (gapDays > MAX_DATE_GAP_DAYS) {
    return { decisionDate: titleDate, warning: `text header date ${textDate} ignored: ${Math.round(gapDays)} days from sudact date ${titleDate}` };
  }
  return {
    decisionDate: textDate,
    sudactDate: titleDate,
    warning: `decision date from the text (${textDate}) differs from sudact (${titleDate ?? "none"})`,
  };
}

const HEADER_NUMBER_RE = /(?:^|\n)\s*(?:Дело|дело)\s*(?:№|N)\s*([^\n]{0,80})/g;

/** Parses a /regular/doc/<id>/ page. Throws SudactPageError for captcha / unrecognised markup. */
export async function parseDocPage(html: string): Promise<SudactDoc> {
  const start = html.search(/<hr class="hr-h1"\s*\/?>/i);
  if (start < 0) {
    throw new SudactPageError(
      looksLikeCaptcha(html) ? "captcha page instead of a decision" : "decision markup not found (no <hr class=\"hr-h1\">)",
      looksLikeCaptcha(html) ? "captcha" : "markup",
    );
  }
  const $ = load(html);
  const title = $("h1").first().text().replace(/\s+/g, " ").trim();

  const afterHr = html.indexOf(">", start) + 1;
  const ends = [/<!--\s*AdFox/i, /<h3>\s*Суд:\s*<\/h3>/i, /<h3>\s*Судебная практика по:/i]
    .map((re) => {
      const i = html.slice(afterHr).search(re);
      return i < 0 ? Infinity : afterHr + i;
    });
  const end = Math.min(...ends, html.length);
  const bodyHtml = html.slice(afterHr, end);
  const text = await parseDocument({ bytes: new TextEncoder().encode(`<html><body>${bodyHtml}</body></html>`), format: "html" });

  const warnings: string[] = [];
  const m = TITLE_RE.exec(title);
  const docTypeRaw = (m?.[1] ?? title.split(/\s+(?:№|от)\s/)[0] ?? "").trim();
  const docType = docTypeRaw ? docTypeRaw.toLowerCase() : undefined;
  const titleDate = (m?.[3] ? findDate(m[3]) : undefined) ?? findDate(title);
  if (!titleDate) warnings.push("date not found in title");
  const { decisionDate, sudactDate, warning } = pickDecisionDate(titleDate, text);
  if (warning) warnings.push(warning);
  if (sudactDate) console.warn(`[sudact] ${warning}: ${title}`);

  const nums = [...titleNumbers(m?.[4] ?? ""), ...titleNumbers(m?.[2] ?? "")];
  let caseNumber = nums[0];
  const headerNums: string[] = [];
  for (const h of text.slice(0, 1500).matchAll(HEADER_NUMBER_RE)) headerNums.push(...findCaseNumbers(h[1]!));
  if (!caseNumber) {
    caseNumber = headerNums[0];
    if (caseNumber) warnings.push("case number taken from the text header");
  }
  if (!caseNumber) warnings.push("case number not found");
  const norm = (n: string) => manifest.caseNumber.normalize(n);
  const relatedCaseNumbers = [...new Set([...headerNums, ...nums])].filter((n) => !caseNumber || norm(n) !== norm(caseNumber));

  const justice = $(".b-justice").first();
  const courtLink = justice.find("a").first();
  const courtLine = (courtLink.length ? courtLink.text() : justice.text().split(" - ")[0] ?? "").replace(/\s+/g, " ").trim();
  const rm = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(courtLine);
  const court = (rm ? rm[1]! : courtLine) || undefined;
  const region = rm?.[2]?.trim() || undefined;
  if (!court) warnings.push("court not found");
  const courtUrlId = /\/regular\/court\/([A-Za-z0-9]+)/.exec(courtLink.attr("href") ?? "")?.[1];
  const category = /\s-\s*([^-]+?)\s*$/.exec(justice.text().replace(/\s+/g, " ").trim())?.[1]?.trim() || undefined;
  const level = court ? matchCourt(court) : undefined;
  const instance = instanceOf(docType, level?.code);

  const topics: TopicLink[] = [];
  const practiceH3 = $("h3").filter((_, h) => /Судебная практика по/.test($(h).text())).first();
  if (practiceH3.length) {
    let el = practiceH3.next();
    for (let i = 0; i < 12 && el.length && el[0]!.tagName !== "div"; i++, el = el.next()) {
      if (el[0]!.tagName !== "a") continue;
      const tm = /^\/practice\/([a-z0-9-]+)\/?$/i.exec(el.attr("href") ?? "");
      if (tm) topics.push({ slug: tm[1]!, title: el.text().replace(/\s+/g, " ").trim() });
    }
  }

  return {
    text,
    title,
    docType,
    caseNumber,
    relatedCaseNumbers,
    decisionDate,
    sudactDate,
    court,
    courtCode: level?.code,
    courtUrlId,
    region,
    category,
    instance,
    topics,
    warnings,
  };
}
