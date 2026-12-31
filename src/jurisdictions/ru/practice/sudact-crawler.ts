/**
 * Resumable, polite crawler of sudact.ru "Судебная практика по гражданским делам".
 *
 * Layout of the archive directory (default data/sudact, git-ignored):
 *   topics.json        sections and topics found on the section pages (cache, --refresh-topics rebuilds it)
 *   progress.json      per topic: pages already processed / topic exhausted
 *   docs.jsonl         append-only manifest, one line per decision (the last line of an id wins)
 *   raw/<id>.html      the decision page exactly as served
 *   errors.jsonl       documents that could not be fetched/recognised (not fatal)
 *
 * Resuming: a topic continues from `pagesDone + 1`; a decision that is in the manifest is never requested again
 * (only the topic is added to its entry). Anti-bot behaviour: 403/429 or a captcha page -> long exponential backoff,
 * after `maxBlocked` consecutive blocks the run stops with CrawlBlockedError (state is kept, rerun later).
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HttpClient } from "./http";
import { parseRobots, type RobotsRules } from "./robots";
import { looksLikeCaptcha, parseDocPage, parseTopicLinks, parseTopicPage, SudactPageError, type TopicLink } from "./sudact-parse";
import {
  domainForTopics,
  EXTRA_SECTION_KEY,
  SUDACT_BASE,
  SUDACT_EXTRA_TOPICS,
  SUDACT_SECTIONS,
  type SudactDomain,
} from "./sudact-topics";

/** sudact lists at most 50 pages per topic. */
export const SUDACT_MAX_PAGES = 50;

export class CrawlBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrawlBlockedError";
  }
}

export interface TopicInfo extends TopicLink {
  /** Section keys the topic is linked from (a topic may sit in several sections). */
  sections: string[];
}

export interface DocMeta {
  title: string;
  docType?: string;
  caseNumber?: string;
  decisionDate?: string;
  court?: string;
  region?: string;
  category?: string;
  instance?: string;
  warnings: string[];
}

export interface ManifestEntry {
  id: string;
  url: string;
  file: string;
  sha256: string;
  bytes: number;
  fetchedAt: string;
  /** Topic slugs under which the decision was listed (and, after parsing, the page's own topics). */
  topics: string[];
  sections: string[];
  domain: SudactDomain | null;
  meta: DocMeta;
}

interface TopicProgress {
  pagesDone: number;
  exhausted: boolean;
  updatedAt: string;
}

export interface CrawlOptions {
  dir: string;
  client: HttpClient;
  /** Pages per topic: a number or "all" (up to 50). Default 2. */
  pages?: number | "all";
  /** Topic slugs or section keys (labor, family, civil-code, housing, social, extra). Default: everything. */
  topics?: string[];
  refreshTopics?: boolean;
  /** Stop after this many newly downloaded decisions (smoke runs). */
  maxDocs?: number;
  /** Consecutive blocked responses before giving up. Default 3. */
  maxBlocked?: number;
  /** First backoff after a block, doubled each time. Default 5 min. */
  blockBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (msg: string) => void;
}

export interface CrawlSummary {
  requests: number;
  downloaded: number;
  alreadyKnown: number;
  errors: number;
  pagesFetched: number;
  topics: { slug: string; pagesDone: number; exhausted: boolean }[];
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

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, path);
}

export async function readManifest(dir: string): Promise<Map<string, ManifestEntry>> {
  const map = new Map<string, ManifestEntry>();
  let txt = "";
  try {
    txt = await readFile(join(dir, "docs.jsonl"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  for (const line of txt.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as ManifestEntry;
      map.set(e.id, e);
    } catch {
      // a torn last line after a crash: the document is simply downloaded again
    }
  }
  return map;
}

export const readTopics = (dir: string) => readJson<TopicInfo[] | null>(join(dir, "topics.json"), null);
export const readProgress = (dir: string) => readJson<Record<string, TopicProgress>>(join(dir, "progress.json"), {});

export async function crawlSudact(o: CrawlOptions): Promise<CrawlSummary> {
  const { dir, client } = o;
  const log = o.log ?? (() => undefined);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? (() => new Date());
  const maxBlocked = o.maxBlocked ?? 3;
  const backoff = o.blockBackoffMs ?? 5 * 60_000;
  const pagesTarget = o.pages === "all" ? SUDACT_MAX_PAGES : Math.min(o.pages ?? 2, SUDACT_MAX_PAGES);
  if (!Number.isInteger(pagesTarget) || pagesTarget < 1) throw new Error("--pages must be a positive integer or --all");
  const base = client.baseUrl(SUDACT_BASE);
  const decoder = new TextDecoder("utf-8");

  client.assertEnabled();
  await mkdir(join(dir, "raw"), { recursive: true });

  const summary: CrawlSummary = { requests: 0, downloaded: 0, alreadyKnown: 0, errors: 0, pagesFetched: 0, topics: [] };
  let blockedStreak = 0;
  let robots: RobotsRules | undefined;

  /** GET with block detection. Returns null for 404. Throws CrawlBlockedError when the site keeps refusing. */
  const get = async (url: string, expect: "listing" | "doc"): Promise<string | null> => {
    const path = new URL(url).pathname + new URL(url).search;
    if (robots && !robots.isAllowed(path)) throw new Error(`robots.txt disallows ${path}; refusing to request it`);
    for (let transient = 0; ; ) {
      try {
        summary.requests++;
        const res = await client.get(url);
        const html = decoder.decode(res.bytes);
        const hasContent = expect === "doc" ? /<hr class="hr-h1"/i.test(html) : /class="results"/i.test(html);
        if (!hasContent && looksLikeCaptcha(html)) throw new SudactPageError("captcha", "captcha");
        blockedStreak = 0;
        return html;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const blocked = (err instanceof SudactPageError && err.kind === "captcha") || /^HTTP (403|429)\b/.test(msg);
        if (blocked) {
          blockedStreak++;
          if (blockedStreak >= maxBlocked) {
            throw new CrawlBlockedError(
              `sudact.ru отказывает в доступе (${msg}) ${blockedStreak} раз подряд (капча/403/429). ` +
                `Прогон остановлен, состояние сохранено: повторите позже (например, через несколько часов), ` +
                `скачанное повторно запрашиваться не будет.`,
            );
          }
          const wait = backoff * 2 ** (blockedStreak - 1);
          log(`blocked (${msg}); backing off ${Math.round(wait / 1000)}s [${blockedStreak}/${maxBlocked}]`);
          await sleep(wait);
          continue;
        }
        if (/^HTTP 404\b/.test(msg)) return null;
        if (++transient >= 3) throw err;
        log(`transient error (${msg}); retry ${transient}/3`);
        await sleep(5000 * 3 ** (transient - 1));
      }
    }
  };

  // robots.txt: fetched once per run; a failure to read it is not a licence to ignore it, but a 404 means "no rules"
  try {
    const res = await client.get(new URL("/robots.txt", base).toString());
    summary.requests++;
    robots = parseRobots(decoder.decode(res.bytes));
  } catch (err) {
    if (!/^HTTP 404\b/.test(err instanceof Error ? err.message : "")) throw new Error(`cannot read robots.txt: ${(err as Error).message}`);
    robots = parseRobots("");
  }

  // 1) topics
  let topics = o.refreshTopics ? null : await readTopics(dir);
  if (!topics) {
    const sectionSlugs = SUDACT_SECTIONS.map((s) => s.slug);
    const found = new Map<string, TopicInfo>();
    for (const s of SUDACT_SECTIONS) {
      const html = await get(new URL(`/practice/${s.slug}/`, base).toString(), "listing");
      if (!html) throw new Error(`section page ${s.slug} not found`);
      for (const t of parseTopicLinks(html, sectionSlugs)) {
        const prev = found.get(t.slug);
        if (prev) prev.sections.push(s.key);
        else found.set(t.slug, { ...t, sections: [s.key] });
      }
    }
    for (const t of SUDACT_EXTRA_TOPICS) if (!found.has(t.slug)) found.set(t.slug, { ...t, sections: [EXTRA_SECTION_KEY] });
    topics = [...found.values()];
    await writeJsonAtomic(join(dir, "topics.json"), topics);
    log(`topics: ${topics.length}`);
  }
  const wanted = o.topics?.length ? new Set(o.topics) : undefined;
  const selected = topics.filter((t) => !wanted || wanted.has(t.slug) || t.sections.some((s) => wanted.has(s)));
  if (wanted && selected.length === 0) throw new Error(`no topic matches --topics ${[...wanted].join(",")}`);

  // 2) pages and decisions
  const manifest = await readManifest(dir);
  const progress = await readProgress(dir);
  const addEntry = async (e: ManifestEntry) => {
    manifest.set(e.id, e);
    await appendFile(join(dir, "docs.jsonl"), `${JSON.stringify(e)}\n`);
  };
  const logError = (id: string, error: string) => {
    summary.errors++;
    log(`error ${id}: ${error}`);
    return appendFile(join(dir, "errors.jsonl"), `${JSON.stringify({ id, error, at: now().toISOString() })}\n`);
  };

  topics: for (const topic of selected) {
    const state = progress[topic.slug] ?? { pagesDone: 0, exhausted: false, updatedAt: "" };
    for (let page = state.pagesDone + 1; page <= pagesTarget && !state.exhausted; page++) {
      if (o.maxDocs !== undefined && summary.downloaded >= o.maxDocs) {
        summary.stopped = `maxDocs=${o.maxDocs} reached`;
        break topics;
      }
      const url = new URL(`/practice/${topic.slug}/${page > 1 ? `?page=${page}` : ""}`, base).toString();
      const html = await get(url, "listing");
      summary.pagesFetched++;
      const listing = html ? parseTopicPage(html) : { refs: [], hasNext: false };
      log(`${topic.slug} p${page}: ${listing.refs.length} decisions`);

      for (const ref of listing.refs) {
        if (o.maxDocs !== undefined && summary.downloaded >= o.maxDocs) {
          summary.stopped = `maxDocs=${o.maxDocs} reached`;
          break topics; // the page is not marked as done: the rest of it is picked up by the next run
        }
        const known = manifest.get(ref.id);
        if (known) {
          summary.alreadyKnown++;
          if (!known.topics.includes(topic.slug)) {
            const topicsAll = [...known.topics, topic.slug];
            await addEntry({
              ...known,
              topics: topicsAll,
              sections: [...new Set([...known.sections, ...topic.sections])],
              domain: domainForTopics(topicsAll),
            });
          }
          continue;
        }
        const docUrl = new URL(`/regular/doc/${ref.id}/`, base).toString();
        const docHtml = await get(docUrl, "doc");
        if (!docHtml) {
          await logError(ref.id, "404");
          continue;
        }
        let parsed: Awaited<ReturnType<typeof parseDocPage>>;
        try {
          parsed = await parseDocPage(docHtml);
        } catch (err) {
          // unrecognised markup: not stored, so that a fixed parser/next run can fetch it again
          await logError(ref.id, err instanceof Error ? err.message : String(err));
          continue;
        }
        const bytes = new TextEncoder().encode(docHtml);
        await writeFile(join(dir, "raw", `${ref.id}.html`), bytes);
        const topicsAll = [...new Set([topic.slug, ...parsed.topics.map((t) => t.slug)])];
        await addEntry({
          id: ref.id,
          url: docUrl,
          file: `raw/${ref.id}.html`,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
          fetchedAt: now().toISOString(),
          topics: topicsAll,
          sections: [...topic.sections],
          domain: domainForTopics(topicsAll),
          meta: {
            title: parsed.title,
            docType: parsed.docType,
            caseNumber: parsed.caseNumber,
            decisionDate: parsed.decisionDate,
            court: parsed.court,
            region: parsed.region,
            category: parsed.category,
            instance: parsed.instance,
            warnings: parsed.warnings,
          },
        });
        summary.downloaded++;
      }

      state.pagesDone = page;
      state.exhausted = !listing.hasNext || listing.refs.length === 0;
      state.updatedAt = now().toISOString();
      progress[topic.slug] = state;
      await writeJsonAtomic(join(dir, "progress.json"), progress);
    }
    summary.topics.push({ slug: topic.slug, pagesDone: state.pagesDone, exhausted: state.exhausted });
  }
  return summary;
}
