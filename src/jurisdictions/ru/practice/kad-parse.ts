import { load } from "cheerio";
import { findDate } from "./document-meta";

export const KAD_BASE = "https://kad.arbitr.ru";
export const KAD_PAGE_SIZE = 25;
export const KAD_MAX_PAGES = 40;

export class KadPageError extends Error {
  constructor(
    message: string,
    readonly kind: "blocked" | "markup" | "api",
  ) {
    super(message);
    this.name = "KadPageError";
  }
}

export interface KadParticipant {
  name: string;
  inn?: string;
  address?: string;
}

export interface KadSearchItem {
  caseId: string;
  caseNumber: string;
  caseType?: string;
  caseName?: string;
  court: string;
  judge?: string;
  registeredAt?: string;
  plaintiffs: KadParticipant[];
  respondents: KadParticipant[];
}

export interface KadSearchPage {
  items: KadSearchItem[];
  page: number;
  pagesCount: number;
  totalCount: number;
}

export interface KadCardDocument {
  id: string;
  url: string;
  title: string;
  docType?: string;
  decisionDate?: string;
  court?: string;
  instanceNumber?: string;
}

export interface KadCard {
  caseNumber?: string;
  caseName?: string;
  category?: string;
  documents: KadCardDocument[];
}

export function looksLikeKadBlock(text: string): boolean {
  return /captcha|smartcaptcha|g-recaptcha|Подтвердите,? что вы не робот|Доступ к сайту .*заблокирован|доступ .*ограничен|Request (?:has been )?blocked|AntiBot|pr_fp|wasm/i.test(
    text,
  );
}

export function kadDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return findDate(value.trim());
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim() : undefined;
}

function participants(value: unknown): KadParticipant[] {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { Participants?: unknown }).Participants)
      ? (value as { Participants: unknown[] }).Participants
      : [];
  return list.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const p = item as Record<string, unknown>;
    const name = text(p.Name ?? p.name);
    return name ? [{ name, inn: text(p.Inn ?? p.inn), address: text(p.Address ?? p.address) }] : [];
  });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new KadPageError("kad: expected a JSON object", "markup");
  return value as Record<string, unknown>;
}

/** Parses the public Caseflow response; no cookies or anti-bot challenges are handled here. */
export function parseKadSearchResponse(input: string | unknown): KadSearchPage {
  let decoded: unknown = input;
  if (typeof input === "string") {
    if (looksLikeKadBlock(input)) throw new KadPageError("kad.arbitr.ru returned an anti-bot page instead of search results", "blocked");
    try {
      decoded = JSON.parse(input);
    } catch {
      throw new KadPageError("kad: search response is not JSON", "markup");
    }
  }
  const root = object(decoded);
  if (root.Success === false) throw new KadPageError(`kad search failed: ${text(root.Message) ?? "unknown error"}`, "api");
  const result = object(root.Result ?? decoded);
  const rawItems = result.Items;
  if (!Array.isArray(rawItems)) throw new KadPageError("kad: search response has no Items array", "markup");
  const items = rawItems.map((raw) => {
    const item = object(raw);
    const caseId = text(item.CaseId ?? item.caseId);
    const caseNumber = text(item.CaseNumber ?? item.caseNumber);
    if (!caseId || !caseNumber) throw new KadPageError("kad: search result has no CaseId/CaseNumber", "markup");
    return {
      caseId,
      caseNumber,
      caseType: text(item.CaseType ?? item.caseType),
      caseName: text(item.CaseName ?? item.CaseTitle ?? item.caseName),
      court: text(item.CourtName ?? item.Court ?? item.court) ?? "Суд не определён",
      judge: text(item.Judge ?? item.judge),
      registeredAt: kadDate(item.Date ?? item.RegistrationDate ?? item.date),
      plaintiffs: participants(item.Plaintiffs ?? item.plaintiffs),
      respondents: participants(item.Respondents ?? item.respondents),
    };
  });
  const page = Number(result.Page ?? 1);
  const totalCount = Number(result.TotalCount ?? result.ItemsCount ?? items.length);
  const pagesCount = Number(result.PagesCount ?? Math.ceil(totalCount / KAD_PAGE_SIZE));
  return {
    items,
    page: Number.isInteger(page) && page > 0 ? page : 1,
    totalCount: Number.isFinite(totalCount) ? totalCount : items.length,
    pagesCount: Number.isFinite(pagesCount) ? pagesCount : items.length ? 1 : 0,
  };
}

function documentId(href: string): string | undefined {
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.exec(href)?.[0];
  if (uuid) return uuid.toLowerCase();
  try {
    const path = new URL(href, KAD_BASE).pathname;
    const last = path.split("/").filter(Boolean).at(-1);
    return last?.replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9_-]/g, "-") || undefined;
  } catch {
    return undefined;
  }
}

/** Parses the server-rendered case card. Dynamically collapsed events must already be present in the HTML. */
export function parseKadCard(html: string, base = KAD_BASE): KadCard {
  if (looksLikeKadBlock(html)) throw new KadPageError("kad.arbitr.ru returned an anti-bot page instead of a case card", "blocked");
  const $ = load(html);
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  const heading = clean($(".b-case-header-title, .b-case-header h1, h1").first().text());
  if (!heading && $("#main-column, .b-case-card-content, .b-case-chrono-content").length === 0) {
    throw new KadPageError("kad: case card markup not found", "markup");
  }
  const caseNumberText = clean($(".b-case-header-number, .b-case-number").first().text()) || heading;
  const caseNumber = /[АA]\d{2}-\d+\/\d{4}/.exec(caseNumberText)?.[0];
  const category = clean($("dt[class^='b-iblock__header'] span, .b-case-type").first().text()) || undefined;
  const documents: KadCardDocument[] = [];
  const seen = new Set<string>();
  $(".b-chrono-item-header, .b-chrono-item").each((_, row) => {
    const item = $(row);
    const link = item
      .find("h2.b-case-result a[href], a.b-case-result-text[href], a[href*='/PdfDocument/'], a[href*='/Document/Pdf/']")
      .first();
    const href = link.attr("href");
    if (!href) return;
    const url = new URL(href, base).toString();
    const id = documentId(href);
    if (!id || seen.has(id)) return;
    seen.add(id);
    const title = clean(link.text()) || clean(item.find("h2.b-case-result").first().text()) || "Судебный акт";
    // only the date of the act: ".b-reg-date" next to it is the day the instance registered the case
    const date = kadDate(clean(item.find(".case-date").first().text()));
    const caseType = clean(item.find(".case-type").first().text());
    const court = clean(item.find(".instantion-name, .case-subject").first().text()) || undefined;
    const instanceNumber = clean(item.find(".b-case-instance-number, .b-reg-incoming_num").first().text()) || undefined;
    documents.push({ id, url, title, docType: caseType || title, decisionDate: date, court, instanceNumber });
  });
  return {
    caseNumber: caseNumber || undefined,
    caseName: heading || undefined,
    category,
    documents,
  };
}

export function kadSearchBody(opts: {
  page: number;
  query?: string;
  caseType?: string;
  dateFrom?: string;
  dateTo?: string;
  courts?: string[];
}): string {
  const query = opts.query?.trim();
  const caseNumbers = query && /^[АA]\d{2}-\d+\/\d{4}$/i.test(query) ? [query] : [];
  return JSON.stringify({
    Page: opts.page,
    Count: KAD_PAGE_SIZE,
    ...(opts.caseType ? { CaseType: opts.caseType } : {}),
    Courts: opts.courts ?? [],
    DateFrom: opts.dateFrom ? `${opts.dateFrom}T00:00:00` : null,
    DateTo: opts.dateTo ? `${opts.dateTo}T23:59:59` : null,
    Sides: query && caseNumbers.length === 0 ? [{ Name: query, Type: -1, ExactMatch: false }] : [],
    Judges: [],
    CaseNumbers: caseNumbers,
    WithVKSInstances: false,
  });
}
