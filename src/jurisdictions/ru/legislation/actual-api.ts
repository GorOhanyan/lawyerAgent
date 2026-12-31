/**
 * Client for the official "Актуальные редакции" portal (actual.pravo.gov.ru, ФСО России).
 * The SPA talks to a JSON API (config.js: HTTP_HOST); the paths below were read from its js bundle:
 *   attrsearch/?bpa=ebpi&q=<json>   search by attributes (6 = number, 7 = name, 5 = date, 4 = kind)
 *   redactions/?bpa=ebpi&t=<json>   list of editions of a document ({hash, ttl:3} = all of them)
 *   redtext?bpa=ebpi&t=<redid>&ttl=3 HTML text of one edition
 * Every response is cached on disk (data/legislation/actual by default) so a run can be resumed and
 * re-parsed without the network (`offline`). One request at a time, a pause between requests, an identifying User-Agent.
 * The portal has no robots.txt (404); the load stays far below what its own SPA produces.
 *
 * Env: PRAVO_ACTUAL_BASE_URL, PRAVO_ACTUAL_MIN_INTERVAL_MS (default 1500), PRAVO_ACTUAL_TIMEOUT_MS,
 *      PRAVO_ACTUAL_MAX_RETRIES, PRAVO_ACTUAL_CACHE_DIR, PRAVO_ACTUAL_USER_AGENT, PRAVO_ACTUAL_RECENT_TTL_HOURS.
 */
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface ActualConfig {
  baseUrl: string;
  minIntervalMs: number;
  timeoutMs: number;
  maxRetries: number;
  cacheDir: string;
  userAgent: string;
  /** The newest ("актуальная") edition may be refined by the portal: re-download it after this many hours. */
  recentTtlHours: number;
  /** Read only the disk cache, whatever its age; a missing file is an error, never a request. */
  offline: boolean;
}

export function actualConfigFromEnv(env: Record<string, string | undefined> = process.env): ActualConfig {
  return {
    baseUrl: (env.PRAVO_ACTUAL_BASE_URL ?? "http://actual.pravo.gov.ru:8000/api/ebpi").replace(/\/+$/, ""),
    minIntervalMs: Number(env.PRAVO_ACTUAL_MIN_INTERVAL_MS ?? 1500),
    timeoutMs: Number(env.PRAVO_ACTUAL_TIMEOUT_MS ?? 60_000),
    maxRetries: Number(env.PRAVO_ACTUAL_MAX_RETRIES ?? 4),
    cacheDir: env.PRAVO_ACTUAL_CACHE_DIR ?? join(process.cwd(), "data", "legislation", "actual"),
    userAgent: env.PRAVO_ACTUAL_USER_AGENT ?? "lawyerAI-ingest/1.0 (court practice analytics; polite single-thread client)",
    recentTtlHours: Number(env.PRAVO_ACTUAL_RECENT_TTL_HOURS ?? 72),
    offline: false,
  };
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface ActualDoc {
  docid: number;
  /** Document hash: the key of every other call. */
  hash: string;
  names: string;
  /** "Федеральный закон от 03.07.2016 № 237-ФЗ" */
  passing: string;
  number: string;
  /** ISO date of adoption. */
  date: string;
  state: string;
}

export interface ActualRedaction {
  redid: number;
  /** ISO date the edition starts to apply. */
  date: string;
  caption: string;
  /** Ordinal of the edition in the portal's list ("159. с 23.10.2026 ..."); the highest one of a day is the fullest. */
  seq: number;
  /** True if the portal has the full consolidated text of this edition. */
  ready: boolean;
  initial: boolean;
  /** The portal's "актуальная" (current) edition. */
  current: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isoFromCompact = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;

export interface ActualClient {
  readonly config: ActualConfig;
  /** Documents with this official number (e.g. "51-ФЗ", "2300-I"), optionally restricted to the main act kinds. */
  searchByNumber(number: string, opts?: { restrictKinds?: boolean }): Promise<ActualDoc[]>;
  /** All editions of a document, oldest first. Same-day editions are all returned (see timeline in actual-pravo.ts). */
  listRedactions(hash: string): Promise<ActualRedaction[]>;
  /** HTML of one edition. */
  redactionHtml(hash: string, red: ActualRedaction): Promise<string>;
}

export function createActualClient(config: ActualConfig = actualConfigFromEnv(), fetchImpl?: FetchLike, clock: { now(): number; sleep(ms: number): Promise<void> } = { now: Date.now, sleep }): ActualClient {
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));
  let nextSlot = 0;

  async function request(path: string): Promise<string> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
      const wait = nextSlot - clock.now();
      if (wait > 0) await clock.sleep(wait);
      nextSlot = clock.now() + config.minIntervalMs;
      try {
        const res = await doFetch(`${config.baseUrl}/${path}`, {
          headers: { "User-Agent": config.userAgent, Accept: "application/json, text/html" },
          signal: AbortSignal.timeout(config.timeoutMs),
        });
        if (res.ok) return await res.text();
        const err = new Error(`actual.pravo.gov.ru ${path.slice(0, 60)}: HTTP ${res.status}`);
        if (res.status < 500 && res.status !== 429) throw Object.assign(err, { fatal: true });
        lastErr = err;
      } catch (err) {
        if ((err as { fatal?: boolean }).fatal) throw err;
        lastErr = err;
      }
      await clock.sleep(Math.min(60_000, 1000 * 2 ** attempt));
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** Disk cache around request(); `maxAgeMs` makes an entry stale (undefined = never). `what` names the entry in errors. */
  async function cached(what: string, file: string, path: string, maxAgeMs?: number): Promise<string> {
    const full = join(config.cacheDir, file);
    if (config.offline) {
      return readFile(full, "utf8").catch((err: Error) => {
        throw new Error(`actual.pravo.gov.ru ${what} is not in the cache and the network is off (${full}): ${err.message}`);
      });
    }
    try {
      const st = await stat(full);
      if (maxAgeMs === undefined || clock.now() - st.mtimeMs < maxAgeMs) return await readFile(full, "utf8");
    } catch {
      // not cached yet
    }
    const body = await request(path);
    await mkdir(dirname(full), { recursive: true });
    const tmp = `${full}.tmp`;
    await writeFile(tmp, body);
    await rename(tmp, full);
    return body;
  }

  const json = <T>(body: string, what: string): T => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error(`actual.pravo.gov.ru ${what}: response is not JSON`);
    }
    const error = (parsed as { error?: string }).error;
    if (error) throw new Error(`actual.pravo.gov.ru ${what}: ${error}`);
    return parsed as T;
  };

  return {
    config,
    async searchByNumber(number, opts) {
      const restrict = opts?.restrictKinds ? 1 : 0;
      const q = encodeURIComponent(
        JSON.stringify([
          { AttrId: 6, AttrMode: 0, Words: [number] },
          { AttrId: 999, AttrMode: 1, Words: [50, "+date", "20220701", 0, restrict] },
        ]),
      );
      const body = await cached(`search ${number}`, `search/${encodeURIComponent(number)}-${restrict}.json`, `attrsearch/?bpa=ebpi&q=${q}`, 7 * 24 * 3600_000);
      const res = json<{ docs?: Array<Record<string, unknown>> }>(body, `search ${number}`);
      return (res.docs ?? [])
        .filter((d) => d.docpass0number === number)
        .map((d) => ({
          docid: Number(d.docid),
          hash: String(d.dochash),
          names: String(d.docnames ?? ""),
          passing: String(d.docpassing ?? ""),
          number: String(d.docpass0number),
          date: isoFromCompact(String(d.docpass0date)),
          state: String(d.docstate ?? ""),
        }));
    },
    async listRedactions(hash) {
      const t = encodeURIComponent(JSON.stringify({ hash, ttl: 3 }));
      // The list changes when the portal publishes a new edition: keep it for a day only.
      const body = await cached(`list of editions of ${hash.slice(0, 8)}`, `doc/${hash}/redactions.json`, `redactions/?bpa=ebpi&t=${t}`, 24 * 3600_000);
      const res = json<{ redactions?: Array<Record<string, unknown>> }>(body, `redactions ${hash.slice(0, 8)}`);
      return (res.redactions ?? [])
        .map((r) => ({
          redid: Number(r.redid),
          date: isoFromCompact(String(r.reddate)),
          caption: String(r.redcaption ?? ""),
          seq: Number.parseInt(String(r.redcaption ?? ""), 10) || 0,
          ready: r.contentcomplete === true && r.hascontent === true,
          initial: r.redinitial === true,
          current: r.actual === true,
        }))
        .sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq || a.redid - b.redid);
    },
    async redactionHtml(hash, red) {
      const maxAge = red.current ? config.recentTtlHours * 3600_000 : undefined;
      const body = await cached(`edition of ${red.date}`, `doc/${hash}/${red.redid}.json`, `redtext?bpa=ebpi&t=${red.redid}&ttl=3`, maxAge);
      const html = json<{ redtext?: string }>(body, `redtext ${red.redid}`).redtext;
      if (!html) throw new Error(`actual.pravo.gov.ru redtext ${red.redid}: empty text`);
      return html;
    },
  };
}
