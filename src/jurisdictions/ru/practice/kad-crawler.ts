import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseDocument, ScanDocumentError } from "@/core/ingest/practice/parse";
import { extractDecisionMeta } from "./document-meta";
import type { HttpClient } from "./http";
import { domainForKad, type KadDomain } from "./kad-domains";
import {
  KAD_BASE,
  KAD_MAX_PAGES,
  KAD_PAGE_SIZE,
  KadPageError,
  kadSearchBody,
  looksLikeKadBlock,
  parseKadCard,
  parseKadSearchResponse,
  type KadCard,
  type KadCardDocument,
  type KadParticipant,
  type KadSearchItem,
} from "./kad-parse";
import { parseRobots, type RobotsRules } from "./robots";

export class KadCrawlBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KadCrawlBlockedError";
  }
}

export interface KadCaseMeta {
  caseNumber: string;
  caseType?: string;
  caseName?: string;
  category?: string;
  court: string;
  judge?: string;
  registeredAt?: string;
  plaintiffs: KadParticipant[];
  respondents: KadParticipant[];
}

export interface KadCaseEntry extends KadCaseMeta {
  id: string;
  url: string;
  file: string;
  sha256: string;
  fetchedAt: string;
}

export type KadTextStatus = "text" | "scan" | "error";

export interface KadDocumentEntry {
  id: string;
  caseId: string;
  url: string;
  file: string;
  textFile?: string;
  sha256: string;
  bytes: number;
  fetchedAt: string;
  title: string;
  docType?: string;
  decisionDate?: string;
  court: string;
  instanceNumber?: string;
  textStatus: KadTextStatus;
  textError?: string;
  domain: KadDomain | null;
  meta: KadCaseMeta;
}

export const KAD_UNKNOWN_COURT = "Суд не определён";

/**
 * Date and court of the act itself: from its line on the card, else from its own header. Never the day the case was
 * registered. The court of the case is that of first instance, so it is the author of a "Решение" only.
 */
export function kadActRequisites(
  doc: Pick<KadCardDocument, "decisionDate" | "court" | "docType">,
  text: string | undefined,
  caseCourt: string,
): { decisionDate?: string; court: string } {
  const own = text === undefined ? undefined : extractDecisionMeta(text);
  const firstInstance = /^(?:заочное\s+)?решение/i.test(doc.docType ?? "");
  return {
    decisionDate: doc.decisionDate ?? own?.decisionDate,
    court: doc.court ?? own?.court ?? (firstInstance ? caseCourt : KAD_UNKNOWN_COURT),
  };
}

interface KadProgress {
  pagesDone: number;
  exhausted: boolean;
  totalCount: number;
  updatedAt: string;
}

export interface KadCrawlOptions {
  dir: string;
  client: HttpClient;
  pages?: number | "all";
  query?: string;
  caseType?: string;
  dateFrom?: string;
  dateTo?: string;
  courts?: string[];
  maxDocs?: number;
  maxBlocked?: number;
  blockBackoffMs?: number;
  respectRobots?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface KadCrawlSummary {
  queryKey: string;
  requests: number;
  pagesFetched: number;
  casesDownloaded: number;
  documentsDownloaded: number;
  alreadyKnown: number;
  scans: number;
  unreadable: number;
  errors: number;
  stopped?: string;
}

const readJson = async <T>(path: string, fallback: T): Promise<T> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
};

async function writeAtomic(path: string, bytes: string | Uint8Array): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
}

const writeJsonAtomic = (path: string, value: unknown) => writeAtomic(path, JSON.stringify(value, null, 2));

async function readJsonLines<T>(path: string, id: (entry: T) => string): Promise<Map<string, T>> {
  const result = new Map<string, T>();
  let contents = "";
  try {
    contents = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  for (const line of contents.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as T;
      result.set(id(entry), entry);
    } catch {
      // A torn final line is ignored; its document is rebuilt from the local file or fetched again.
    }
  }
  return result;
}

export const readKadManifest = (dir: string) => readJsonLines<KadDocumentEntry>(join(dir, "documents.jsonl"), (entry) => entry.id);
export const readKadCases = (dir: string) => readJsonLines<KadCaseEntry>(join(dir, "cases.jsonl"), (entry) => entry.id);
export const readKadProgress = (dir: string) => readJson<Record<string, KadProgress>>(join(dir, "progress.json"), {});

function searchKey(opts: Pick<KadCrawlOptions, "query" | "caseType" | "dateFrom" | "dateTo" | "courts">): string {
  const canonical = JSON.stringify({
    query: opts.query ?? "",
    caseType: opts.caseType ?? "G",
    dateFrom: opts.dateFrom ?? "",
    dateTo: opts.dateTo ?? "",
    courts: opts.courts ?? [],
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (value: string) => new TextEncoder().encode(value);

/** Resumable Caseflow crawl. The default search is civil cases ("G"); the site caps one search at 40 pages. */
export async function crawlKad(opts: KadCrawlOptions): Promise<KadCrawlSummary> {
  const { dir, client } = opts;
  const log = opts.log ?? (() => undefined);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? (() => new Date());
  const maxBlocked = opts.maxBlocked ?? 3;
  const blockBackoff = opts.blockBackoffMs ?? 5 * 60_000;
  const pagesTarget = opts.pages === "all" ? KAD_MAX_PAGES : Math.min(opts.pages ?? 2, KAD_MAX_PAGES);
  if (!Number.isInteger(pagesTarget) || pagesTarget < 1) throw new Error("--pages must be a positive integer or --all");
  const base = client.baseUrl(KAD_BASE);
  const key = searchKey(opts);
  const caseType = opts.caseType ?? "G";

  client.assertEnabled();
  await mkdir(join(dir, "search", key), { recursive: true });
  await mkdir(join(dir, "cases"), { recursive: true });
  await mkdir(join(dir, "documents"), { recursive: true });

  const summary: KadCrawlSummary = {
    queryKey: key,
    requests: 0,
    pagesFetched: 0,
    casesDownloaded: 0,
    documentsDownloaded: 0,
    alreadyKnown: 0,
    scans: 0,
    unreadable: 0,
    errors: 0,
  };
  let blockedStreak = 0;
  let robots: RobotsRules | undefined;

  const request = async (
    url: string,
    requestOpts: { body?: string; kind: "search" | "card" | "pdf" } = { kind: "card" },
  ): Promise<Uint8Array | null> => {
    const parsed = new URL(url);
    const path = parsed.pathname + parsed.search;
    if (robots && !robots.isAllowed(path)) throw new Error(`robots.txt disallows ${path}; refusing to request it`);
    for (let transient = 0; ; ) {
      try {
        summary.requests++;
        const response = await client.request(url, {
          method: requestOpts.body ? "POST" : "GET",
          body: requestOpts.body,
          headers: requestOpts.body
            ? { "content-type": "application/json", "x-date-format": "iso", "x-requested-with": "XMLHttpRequest" }
            : undefined,
        });
        const beginning = new TextDecoder().decode(response.bytes.subarray(0, 4096));
        if (looksLikeKadBlock(beginning)) throw new KadPageError("captcha or anti-bot page", "blocked");
        if (requestOpts.kind === "pdf" && !/^\s*%PDF-/.test(beginning)) {
          throw new KadPageError("document response is not a PDF", "markup");
        }
        blockedStreak = 0;
        return response.bytes;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const blocked = (err instanceof KadPageError && err.kind === "blocked") || /^HTTP (403|429)\b/.test(message);
        if (blocked) {
          blockedStreak++;
          if (blockedStreak >= maxBlocked) {
            throw new KadCrawlBlockedError(
              `kad.arbitr.ru отказывает в доступе (${message}) ${blockedStreak} раз подряд (капча/403/429). ` +
                "Обход защиты не выполняется. Состояние сохранено; повторите запуск позже.",
            );
          }
          const wait = blockBackoff * 2 ** (blockedStreak - 1);
          log(`blocked (${message}); backing off ${Math.round(wait / 1000)}s [${blockedStreak}/${maxBlocked}]`);
          await sleep(wait);
          continue;
        }
        if (/^HTTP 404\b/.test(message)) return null;
        if (++transient >= 3) throw err;
        log(`transient error (${message}); retry ${transient}/3`);
        await sleep(5000 * 3 ** (transient - 1));
      }
    }
  };

  if (opts.respectRobots !== false) {
    try {
      summary.requests++;
      const response = await client.get(new URL("/robots.txt", base).toString());
      robots = parseRobots(new TextDecoder().decode(response.bytes));
    } catch (err) {
      if (!/^HTTP 404\b/.test(err instanceof Error ? err.message : "")) {
        throw new Error(`cannot read robots.txt: ${(err as Error).message}`);
      }
      robots = parseRobots("");
    }
  }

  const [manifest, cases, progress] = await Promise.all([readKadManifest(dir), readKadCases(dir), readKadProgress(dir)]);
  const state = progress[key] ?? { pagesDone: 0, exhausted: false, totalCount: 0, updatedAt: "" };
  const logError = async (id: string, error: string) => {
    summary.errors++;
    log(`error ${id}: ${error}`);
    await appendFile(join(dir, "errors.jsonl"), `${JSON.stringify({ id, error, at: now().toISOString() })}\n`);
  };
  const addDocument = async (entry: KadDocumentEntry) => {
    manifest.set(entry.id, entry);
    await writeJsonAtomic(join(dir, `${entry.file}.json`), entry);
    await appendFile(join(dir, "documents.jsonl"), `${JSON.stringify(entry)}\n`);
  };
  const addCase = async (entry: KadCaseEntry) => {
    cases.set(entry.id, entry);
    await appendFile(join(dir, "cases.jsonl"), `${JSON.stringify(entry)}\n`);
  };
  const caseMeta = (item: KadSearchItem, card?: KadCard): KadCaseMeta => ({
    caseNumber: card?.caseNumber ?? item.caseNumber,
    caseType: item.caseType,
    caseName: card?.caseName ?? item.caseName,
    category: card?.category,
    court: item.court,
    judge: item.judge,
    registeredAt: item.registeredAt,
    plaintiffs: item.plaintiffs,
    respondents: item.respondents,
  });
  const reachedLimit = () => opts.maxDocs !== undefined && summary.documentsDownloaded >= opts.maxDocs;

  pages: for (let page = state.pagesDone + 1; page <= pagesTarget && !state.exhausted; page++) {
    if (reachedLimit()) {
      summary.stopped = `maxDocs=${opts.maxDocs} reached`;
      break;
    }
    const searchPath = join(dir, "search", key, `page-${page}.json`);
    let searchBytes: Uint8Array;
    try {
      searchBytes = await readFile(searchPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const body = kadSearchBody({
        page,
        query: opts.query,
        caseType,
        dateFrom: opts.dateFrom,
        dateTo: opts.dateTo,
        courts: opts.courts,
      });
      const fetched = await request(new URL("/Kad/SearchInstances", base).toString(), { body, kind: "search" });
      if (!fetched) throw new Error(`kad search page ${page} not found`);
      searchBytes = fetched;
      await writeAtomic(searchPath, searchBytes);
    }
    const listing = parseKadSearchResponse(new TextDecoder().decode(searchBytes));
    summary.pagesFetched++;
    log(`search p${page}: ${listing.items.length} cases (${listing.totalCount} total)`);

    for (const item of listing.items) {
      if (reachedLimit()) {
        summary.stopped = `maxDocs=${opts.maxDocs} reached`;
        break pages;
      }
      const casePath = join(dir, "cases", `${item.caseId}.html`);
      let cardBytes: Uint8Array;
      let downloadedCard = false;
      try {
        cardBytes = await readFile(casePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        const fetched = await request(new URL(`/Card/${item.caseId}`, base).toString(), { kind: "card" });
        if (!fetched) {
          await logError(item.caseId, "case card 404");
          continue;
        }
        cardBytes = fetched;
        downloadedCard = true;
      }
      let card: KadCard;
      try {
        card = parseKadCard(new TextDecoder().decode(cardBytes), base);
      } catch (err) {
        if (err instanceof KadPageError && err.kind === "blocked") throw err;
        await logError(item.caseId, err instanceof Error ? err.message : String(err));
        continue;
      }
      if (downloadedCard) await writeAtomic(casePath, cardBytes);
      const meta = caseMeta(item, card);

      for (const doc of card.documents) {
        if (reachedLimit()) {
          summary.stopped = `maxDocs=${opts.maxDocs} reached`;
          break pages;
        }
        const id = `${item.caseId}:${doc.id}`;
        if (manifest.has(id)) {
          summary.alreadyKnown++;
          continue;
        }
        const relative = `documents/${item.caseId}/${doc.id}.pdf`;
        const documentPath = join(dir, relative);
        await mkdir(join(dir, "documents", item.caseId), { recursive: true });
        let bytes: Uint8Array;
        let downloadedDocument = false;
        try {
          bytes = await readFile(documentPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          try {
            const fetched = await request(doc.url, { kind: "pdf" });
            if (!fetched) {
              await logError(id, "document 404");
              continue;
            }
            bytes = fetched;
            downloadedDocument = true;
          } catch (err) {
            if (err instanceof KadCrawlBlockedError) throw err;
            await logError(id, err instanceof Error ? err.message : String(err));
            continue;
          }
        }

        let text: string | undefined;
        let textStatus: KadTextStatus = "text";
        let textError: string | undefined;
        try {
          text = await parseDocument({ bytes, format: "pdf" });
        } catch (err) {
          textStatus = err instanceof ScanDocumentError ? "scan" : "error";
          textError = err instanceof Error ? err.message : String(err);
          if (textStatus === "scan") summary.scans++;
          else summary.unreadable++;
        }
        const textFile = text === undefined ? undefined : `${relative.slice(0, -4)}.txt`;
        if (downloadedDocument) await writeAtomic(documentPath, bytes);
        if (textFile && text !== undefined) await writeAtomic(join(dir, textFile), utf8(text));
        await addDocument({
          id,
          caseId: item.caseId,
          url: doc.url,
          file: relative,
          textFile,
          sha256: sha256(bytes),
          bytes: bytes.length,
          fetchedAt: now().toISOString(),
          title: doc.title,
          docType: doc.docType,
          ...kadActRequisites(doc, text, item.court),
          instanceNumber: doc.instanceNumber,
          textStatus,
          textError,
          domain: domainForKad({ caseName: meta.caseName, title: doc.title, text, caseType: meta.caseType }),
          meta,
        });
        summary.documentsDownloaded++;
      }

      if (!cases.has(item.caseId)) {
        await addCase({
          ...meta,
          id: item.caseId,
          url: new URL(`/Card/${item.caseId}`, base).toString(),
          file: `cases/${item.caseId}.html`,
          sha256: sha256(cardBytes),
          fetchedAt: now().toISOString(),
        });
        summary.casesDownloaded++;
      }
    }

    state.pagesDone = page;
    state.totalCount = listing.totalCount;
    state.exhausted = listing.items.length === 0 || page >= listing.pagesCount || listing.items.length < KAD_PAGE_SIZE;
    state.updatedAt = now().toISOString();
    progress[key] = state;
    await writeJsonAtomic(join(dir, "progress.json"), progress);
  }
  return summary;
}
