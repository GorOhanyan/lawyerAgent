/**
 * pravo.gov.ru (official publication portal) adapter: thin HTTP client + mapping.
 * NOTE: the portal publishes acts as ORIGINALLY published (not consolidated editions); amendments are
 * separate acts. So this adapter yields the initial text of each act (one revision); consolidated
 * editions come from К+/Гарант exports. Endpoint paths/field names below are assumptions (PRAVO_ENDPOINTS,
 * mapListItem) to verify against the live portal; the network is never touched in tests (inject `fetch`).
 *
 * Env: PRAVO_GOV_BASE_URL, PRAVO_GOV_MIN_INTERVAL_MS, PRAVO_GOV_TIMEOUT_MS, PRAVO_GOV_MAX_RETRIES,
 *      PRAVO_GOV_PAGE_SIZE, PRAVO_GOV_EO_NUMBERS, PRAVO_GOV_USER_AGENT.
 */
import type { LegislationSource, RawAct, RawProvisionRevision, SyncOptions } from "@/plugins/registry";
import { parseActText } from "./parse-act";
import { htmlToLines } from "./readers";

export const PRAVO_ENDPOINTS = {
  /** Paged document list; params: Index (1-based), PageSize, PublishDateFrom (dd.mm.yyyy). */
  list: "/api/Documents",
  /** HTML text of one document by eoNumber (official publication number). */
  text: (eoNumber: string) => `/Document/Text/${encodeURIComponent(eoNumber)}`,
  view: (eoNumber: string) => `/Document/View/${encodeURIComponent(eoNumber)}`,
};

interface ListItem {
  eoNumber?: string;
  title?: string;
  complexName?: string;
  number?: string;
  documentDate?: string; // ISO datetime
  signDate?: string;
}

export interface PravoGovConfig {
  baseUrl: string;
  minIntervalMs: number;
  timeoutMs: number;
  maxRetries: number;
  pageSize: number;
  eoNumbers: string[];
  userAgent: string;
}

export function pravoGovConfigFromEnv(env: Record<string, string | undefined> = process.env): PravoGovConfig {
  return {
    baseUrl: (env.PRAVO_GOV_BASE_URL ?? "https://publication.pravo.gov.ru").replace(/\/+$/, ""),
    minIntervalMs: Number(env.PRAVO_GOV_MIN_INTERVAL_MS ?? 1000),
    timeoutMs: Number(env.PRAVO_GOV_TIMEOUT_MS ?? 30_000),
    maxRetries: Number(env.PRAVO_GOV_MAX_RETRIES ?? 3),
    pageSize: Number(env.PRAVO_GOV_PAGE_SIZE ?? 30),
    eoNumbers: (env.PRAVO_GOV_EO_NUMBERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    userAgent: env.PRAVO_GOV_USER_AGENT ?? "lawyerAI-ingest/1.0",
  };
}

type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isoDay(d?: string): string | undefined {
  return d && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : undefined;
}

export function mapListItem(item: ListItem, baseUrl: string): RawAct | null {
  if (!item.eoNumber) return null;
  const date = isoDay(item.documentDate ?? item.signDate);
  const number = item.number?.replace(/^(?:N|№)\s*/i, "").trim();
  return {
    externalId: number && date ? `${number}@${date}` : `pravo:${item.eoNumber}`,
    kind: "other",
    title: item.complexName ?? item.title ?? item.eoNumber,
    number,
    adoptedAt: date,
    url: `${baseUrl}${PRAVO_ENDPOINTS.view(item.eoNumber)}`,
    metadata: { eoNumber: item.eoNumber },
  };
}

export function createPravoGovSource(
  config: PravoGovConfig = pravoGovConfigFromEnv(),
  fetchImpl?: FetchLike,
): LegislationSource {
  let lastRequestAt = 0;
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));

  async function request(path: string, signal?: AbortSignal) {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
      const wait = lastRequestAt + config.minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();
      try {
        const res = await doFetch(`${config.baseUrl}${path}`, {
          headers: { "User-Agent": config.userAgent },
          signal: signal ?? AbortSignal.timeout(config.timeoutMs),
        });
        if (res.ok) return res;
        if (res.status < 500 && res.status !== 429) throw new Error(`pravo.gov.ru ${path}: HTTP ${res.status}`);
        lastErr = new Error(`pravo.gov.ru ${path}: HTTP ${res.status}`);
      } catch (err) {
        if (err instanceof Error && /HTTP 4\d\d/.test(err.message) && !/HTTP 429/.test(err.message)) throw err;
        lastErr = err;
      }
      await sleep(Math.min(30_000, 500 * 2 ** attempt));
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  return {
    id: "pravo-gov",
    name: "pravo.gov.ru",
    async *fetchActs(opts?: SyncOptions): AsyncIterable<RawAct> {
      let n = 0;
      const limit = opts?.limit;
      if (config.eoNumbers.length > 0) {
        for (const eo of config.eoNumbers) {
          if (limit !== undefined && n++ >= limit) return;
          const act = mapListItem({ eoNumber: eo }, config.baseUrl);
          if (act) yield act;
        }
        return;
      }
      const from = opts?.since ? `&PublishDateFrom=${opts.since.toISOString().slice(0, 10).split("-").reverse().join(".")}` : "";
      for (let index = 1; ; index++) {
        const res = await request(`${PRAVO_ENDPOINTS.list}?Index=${index}&PageSize=${config.pageSize}${from}`, opts?.signal);
        const body = (await res.json()) as { items?: ListItem[]; pagesTotalCount?: number };
        const items = body.items ?? [];
        for (const item of items) {
          if (limit !== undefined && n >= limit) return;
          const act = mapListItem(item, config.baseUrl);
          if (act) { n++; yield act; }
        }
        if (items.length === 0 || index >= (body.pagesTotalCount ?? index)) return;
      }
    },
    async *fetchRevisions(act: RawAct, opts?: SyncOptions): AsyncIterable<RawProvisionRevision> {
      const eo = act.metadata?.eoNumber;
      if (typeof eo !== "string") throw new Error(`pravo-gov: act ${act.externalId} has no eoNumber`);
      const res = await request(PRAVO_ENDPOINTS.text(eo), opts?.signal);
      const lines = await htmlToLines(Buffer.from(await res.arrayBuffer()));
      const parsed = parseActText(lines, { flavor: "generic", fallbackId: act.externalId });
      // First-publication text: valid from the adoption date known from the list (header date as fallback).
      const validFrom = act.adoptedAt ?? parsed.editionDate;
      for (const rev of parsed.revisions) yield { ...rev, validFrom, revisionRef: `pravo.gov.ru:${eo}` };
    },
  };
}
