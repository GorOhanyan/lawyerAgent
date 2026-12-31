/**
 * CLI: pnpm crawl:sudact [--pages 2 | --all] [--topics po-tszh,housing,...] [--dir data/sudact]
 *        [--refresh-topics] [--max-docs N] [--import] [--report]
 *      pnpm crawl:sudact --refresh [--dry]
 *
 * Downloads sudact.ru "Судебная практика по гражданским делам" into <dir> (raw HTML + manifest), resumable:
 * rerun with a bigger --pages / --all to continue, nothing already saved is requested again.
 * Needs PRACTICE_SUDACT_ENABLED=true (operator confirms the site's terms). Politeness: one request per
 * PRACTICE_HTTP_MIN_INTERVAL_MS (default 2000 ms), one thread, robots.txt honoured, long backoff on captcha/403/429.
 *   --import  after the crawl: ingestPractice (source sudact-archive) into DATABASE_URL for every mapped domain
 *   --report  only print the archive statistics (no network)
 *   --refresh only recompute date, court level and instance of the decisions already in DATABASE_URL (no network,
 *             no archive; --dry reports without writing). Back up the database first, then run `pnpm regroup --j ru`.
 * Exit code: 3 when the site refuses access, 1 when a document failed to import.
 */
import { parseArgs } from "node:util";
import { closeDb } from "@/core/db";
import { loadEnv } from "@/core/env";
import { ingestPractice } from "@/core/ingest";
import { createHttpClient } from "@/jurisdictions/ru/practice/http";
import { crawlSudact, CrawlBlockedError, readManifest, readProgress, readTopics } from "@/jurisdictions/ru/practice/sudact-crawler";
import { excludedReason } from "@/jurisdictions/ru/practice/sudact-archive";
import { refreshSudact } from "@/jurisdictions/ru/practice/sudact-refresh";
import { SUDACT_DOMAINS, domainForTopics } from "@/jurisdictions/ru/practice/sudact-topics";

export interface ArchiveReport {
  total: number;
  bySection: Record<string, number>;
  byTopic: Record<string, { title: string; docs: number; pagesDone: number; exhausted: boolean }>;
  /** Decisions that will be imported (mapped to a domain and civil), per domain. */
  byDomain: Record<string, number>;
  /** Mapped decisions dropped as non-civil (criminal / koap / kas), by reason and by domain they would have gone to. */
  excluded: { byReason: Record<string, number>; byDomain: Record<string, Record<string, number>> };
  unmappedByTopic: Record<string, number>;
  metadata: { complete: number; missingCaseNumber: number; missingDate: number; missingCourt: number; withWarnings: number };
}

/** Statistics of an archive: decisions per section/topic/domain and the share of recognised metadata. */
export async function archiveReport(dir: string): Promise<ArchiveReport> {
  const manifest = await readManifest(dir);
  const topics = (await readTopics(dir)) ?? [];
  const progress = await readProgress(dir);
  const title = new Map(topics.map((t) => [t.slug, t.title]));
  const rep: ArchiveReport = {
    total: manifest.size,
    bySection: {},
    byTopic: {},
    byDomain: {},
    excluded: { byReason: {}, byDomain: {} },
    unmappedByTopic: {},
    metadata: { complete: 0, missingCaseNumber: 0, missingDate: 0, missingCourt: 0, withWarnings: 0 },
  };
  const inc = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);
  for (const e of manifest.values()) {
    for (const s of e.sections) inc(rep.bySection, s);
    const domain = domainForTopics(e.topics);
    const reason = domain ? await excludedReason(dir, e) : undefined;
    if (reason && domain) {
      inc(rep.excluded.byReason, reason);
      inc((rep.excluded.byDomain[domain] ??= {}), reason);
    } else inc(rep.byDomain, domain ?? "(без домена)");
    if (!domain) for (const t of e.topics) inc(rep.unmappedByTopic, t);
    for (const t of e.topics) {
      const row = (rep.byTopic[t] ??= { title: title.get(t) ?? t, docs: 0, pagesDone: progress[t]?.pagesDone ?? 0, exhausted: progress[t]?.exhausted ?? false });
      row.docs++;
    }
    const m = e.meta;
    if (!m.caseNumber) rep.metadata.missingCaseNumber++;
    if (!m.decisionDate) rep.metadata.missingDate++;
    if (!m.court) rep.metadata.missingCourt++;
    if (m.caseNumber && m.decisionDate && m.court) rep.metadata.complete++;
    if (m.warnings.length) rep.metadata.withWarnings++;
  }
  return rep;
}

export interface CrawlCliDeps {
  ingest?: typeof ingestPractice;
  log?: (...a: unknown[]) => void;
}

/** Runs the CLI and returns its exit code: 3 when the site refuses access, 1 when a document failed to import. */
export async function runCrawlSudact(argv: string[], deps: CrawlCliDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const ingest = deps.ingest ?? ingestPractice;
  let exitCode = 0;
  const { values } = parseArgs({
    args: argv,
    options: {
      pages: { type: "string" },
      all: { type: "boolean", default: false },
      topics: { type: "string" },
      dir: { type: "string", default: "data/sudact" },
      "refresh-topics": { type: "boolean", default: false },
      "max-docs": { type: "string" },
      import: { type: "boolean", default: false },
      report: { type: "boolean", default: false },
      refresh: { type: "boolean", default: false },
      dry: { type: "boolean", default: false },
    },
  });
  if (values.dry && !values.refresh) throw new Error("--dry goes with --refresh only");
  if (values.refresh) {
    log(values.dry ? "DRY RUN, nothing is written:" : "refreshed:", JSON.stringify(await refreshSudact({ dry: values.dry })));
    return 0;
  }
  const dir = values.dir!;
  if (!values.report) {
    if (values.all && values.pages) throw new Error("use either --pages N or --all");
    const pages = values.all ? "all" : values.pages === undefined ? 2 : Number(values.pages);
    const maxDocs = values["max-docs"] === undefined ? undefined : Number(values["max-docs"]);
    if (maxDocs !== undefined && !(Number.isInteger(maxDocs) && maxDocs > 0)) throw new Error("--max-docs must be a positive integer");
    // one attempt per request: retries and backoff are decided by the crawler (it must not hammer a blocking site)
    const client = createHttpClient({ id: "sudact", maxAttempts: 1 });
    try {
      const summary = await crawlSudact({
        dir,
        client,
        pages: pages as number | "all",
        topics: values.topics?.split(",").map((s) => s.trim()).filter(Boolean),
        refreshTopics: values["refresh-topics"],
        maxDocs,
        log: (m) => log(new Date().toISOString().slice(11, 19), m),
      });
      log("crawl:", JSON.stringify({ ...summary, topics: summary.topics.length }));
    } catch (err) {
      if (err instanceof CrawlBlockedError) {
        console.error(`\n${err.message}`);
        exitCode = 3;
      } else throw err;
    }
  }
  if (values.import && !exitCode) {
    for (const domain of SUDACT_DOMAINS) {
      const stats = await ingest({ jurisdiction: "ru", domain, sourceId: "sudact-archive", dir });
      if (stats.errors.length) exitCode = 1;
      log(`import ${domain}:`, JSON.stringify({ ...stats, errors: stats.errors.length }));
      for (const e of stats.errors.slice(0, 10)) log("  error", e.ref, e.error);
    }
  }
  log(JSON.stringify(await archiveReport(dir), null, 2));
  return exitCode;
}

if (process.argv[1]?.endsWith("crawl-sudact.ts")) {
  loadEnv();
  runCrawlSudact(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}
