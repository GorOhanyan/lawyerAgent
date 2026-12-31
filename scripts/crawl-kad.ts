/**
 * CLI: pnpm tsx scripts/crawl-kad.ts [--pages 2 | --all] [--query TEXT] [--type G|A|B]
 *        [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--dir data/kad] [--max-docs N] [--import] [--report]
 *
 * Caseflow exposes at most 40 pages of 25 cases per search. Use date ranges for larger crawls. PDFs without
 * a text layer stay in the archive with status "scan"; OCR is deliberately not performed. --import sends
 * readable, domain-mapped documents through ingestPractice with source id "kad" (dedup by content_hash).
 * Exit code: 3 when the site refuses access, 1 when a document failed to import.
 */
import { parseArgs } from "node:util";
import { closeDb } from "@/core/db";
import { loadEnv } from "@/core/env";
import { ingestPractice } from "@/core/ingest";
import { createHttpClient } from "@/jurisdictions/ru/practice/http";
import { crawlKad, KadCrawlBlockedError, KAD_UNKNOWN_COURT, readKadCases, readKadManifest, readKadProgress } from "@/jurisdictions/ru/practice/kad-crawler";
import { KAD_DOMAINS } from "@/jurisdictions/ru/practice/kad-domains";

export interface KadArchiveReport {
  cases: number;
  documents: number;
  byCaseType: Record<string, number>;
  byDomain: Record<string, number>;
  byDate: Record<string, number>;
  text: { withText: number; scans: number; unreadable: number };
  metadata: { complete: number; missingCaseNumber: number; missingDate: number; missingCourt: number };
  searches: Record<string, { pagesDone: number; exhausted: boolean; totalCount: number }>;
}

export async function kadArchiveReport(dir: string): Promise<KadArchiveReport> {
  const [manifest, cases, progress] = await Promise.all([readKadManifest(dir), readKadCases(dir), readKadProgress(dir)]);
  const report: KadArchiveReport = {
    cases: cases.size,
    documents: manifest.size,
    byCaseType: {},
    byDomain: {},
    byDate: {},
    text: { withText: 0, scans: 0, unreadable: 0 },
    metadata: { complete: 0, missingCaseNumber: 0, missingDate: 0, missingCourt: 0 },
    searches: {},
  };
  const inc = (target: Record<string, number>, key: string) => (target[key] = (target[key] ?? 0) + 1);
  for (const entry of manifest.values()) {
    inc(report.byCaseType, entry.meta.caseType ?? "(не указан)");
    inc(report.byDomain, entry.domain ?? "(без домена)");
    inc(report.byDate, entry.decisionDate ?? "(без даты)");
    if (entry.textStatus === "text") report.text.withText++;
    else if (entry.textStatus === "scan") report.text.scans++;
    else report.text.unreadable++;
    if (!entry.meta.caseNumber) report.metadata.missingCaseNumber++;
    if (!entry.decisionDate) report.metadata.missingDate++;
    const court = entry.court && entry.court !== KAD_UNKNOWN_COURT;
    if (!court) report.metadata.missingCourt++;
    if (entry.meta.caseNumber && entry.decisionDate && court) report.metadata.complete++;
  }
  for (const [key, state] of Object.entries(progress)) {
    report.searches[key] = { pagesDone: state.pagesDone, exhausted: state.exhausted, totalCount: state.totalCount };
  }
  return report;
}

export interface CrawlCliDeps {
  ingest?: typeof ingestPractice;
  log?: (...a: unknown[]) => void;
}

/** Runs the CLI and returns its exit code: 3 when the site refuses access, 1 when a document failed to import. */
export async function runCrawlKad(argv: string[], deps: CrawlCliDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const ingest = deps.ingest ?? ingestPractice;
  let exitCode = 0;
  const { values } = parseArgs({
    args: argv,
    options: {
      pages: { type: "string" },
      all: { type: "boolean", default: false },
      query: { type: "string" },
      type: { type: "string", default: "G" },
      from: { type: "string" },
      to: { type: "string" },
      courts: { type: "string" },
      dir: { type: "string", default: "data/kad" },
      "max-docs": { type: "string" },
      import: { type: "boolean", default: false },
      report: { type: "boolean", default: false },
    },
  });
  const dir = values.dir!;
  if (!values.report) {
    if (values.all && values.pages) throw new Error("use either --pages N or --all");
    const pages = values.all ? "all" : values.pages === undefined ? 2 : Number(values.pages);
    const maxDocs = values["max-docs"] === undefined ? undefined : Number(values["max-docs"]);
    if (maxDocs !== undefined && !(Number.isInteger(maxDocs) && maxDocs > 0)) throw new Error("--max-docs must be a positive integer");
    const client = createHttpClient({ id: "kad", maxAttempts: 1 });
    try {
      const summary = await crawlKad({
        dir,
        client,
        pages: pages as number | "all",
        query: values.query,
        caseType: values.type,
        dateFrom: values.from,
        dateTo: values.to,
        courts: values.courts?.split(",").map((value) => value.trim()).filter(Boolean),
        maxDocs,
        log: (message) => log(new Date().toISOString().slice(11, 19), message),
      });
      log("crawl:", JSON.stringify(summary));
    } catch (err) {
      if (err instanceof KadCrawlBlockedError) {
        console.error(`\n${err.message}`);
        exitCode = 3;
      } else throw err;
    }
  }
  if (values.import && !exitCode) {
    for (const domain of KAD_DOMAINS) {
      const stats = await ingest({ jurisdiction: "ru", domain, sourceId: "kad", dir });
      if (stats.errors.length) exitCode = 1;
      log(`import ${domain}:`, JSON.stringify({ ...stats, errors: stats.errors.length }));
      for (const error of stats.errors.slice(0, 10)) log("  error", error.ref, error.error);
    }
  }
  log(JSON.stringify(await kadArchiveReport(dir), null, 2));
  return exitCode;
}

if (process.argv[1]?.endsWith("crawl-kad.ts")) {
  loadEnv();
  runCrawlKad(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}
