/**
 * CLI: pnpm ingest --j <code> --d <area/slug> [--source <id>] [--dir <path>] [--limit <n>] [--embed] [--extract]
 *      pnpm ingest --j <code> --legislation --source <id> [--dir <path>] [--limit <n>]
 *      --source   practice: "files" (a local folder) by default; legislation: required, some sources use the network
 *      --embed    embed chunks (embedding IS NULL) of the jurisdiction/domain after the import
 *      --extract  extract cards (+ label outcomes) for decisions of the domain that have none
 *      pnpm ingest:sample   (50 invented decisions + one act, see README.md)
 * Exit code: 1 if any document, act or card failed (the rest is still imported; re-running retries only what is missing).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { closeDb } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { loadEnv } from "@/core/env";
import { ingestLegislation, ingestPractice } from "@/core/ingest";
import { embedChunks, type Embedder } from "@/core/retrieval";
import type { ExtractDeps } from "@/core/extract";
import type { AnyDb } from "@/core/ingest";
import { getRegistry, type PluginRegistry } from "@/plugins/registry";
import { extractMissingCards } from "@/worker/tasks";
import { SAMPLE_JURISDICTION, writeSampleCorpus } from "./sample-corpus";

export interface IngestCliDeps {
  db?: AnyDb;
  registry?: PluginRegistry;
  embedder?: Embedder;
  llm?: ExtractDeps["llm"];
  log?: (...a: unknown[]) => void;
}

/**
 * `--sample`: generates the synthetic corpus (50 decisions in 3 domains + one act in 2 editions) in a temp
 * folder and imports it through the normal adapters. No LLM, no network. Target DB: DATABASE_URL if set,
 * otherwise an in-memory PGlite (dev dependency) that disappears with the process. Re-running is a no-op
 * (content-hash dedup, unchanged revisions). A database with other decisions or laws is refused, and so is
 * an ordinary import into a database that holds the sample.
 */
async function runSample(deps: IngestCliDeps, log: (...a: unknown[]) => void): Promise<Record<string, unknown>> {
  const registry = deps.registry ?? getRegistry();
  let db = deps.db;
  let closePglite: (() => Promise<void>) | undefined;
  if (!db && !process.env.DATABASE_URL) {
    const { createTestDb } = await import("@/core/ingest/practice/testing");
    const mem = await createTestDb();
    db = mem.db;
    closePglite = mem.close;
    log("DATABASE_URL is not set: importing into an in-memory PGlite (nothing is kept after the run)");
  }
  const root = await mkdtemp(join(tmpdir(), "lawyerai-sample-"));
  try {
    const corpus = await writeSampleCorpus(root);
    const ingestDeps = db || deps.registry ? { db, registry } : undefined;
    if (db) await syncPlugins(db as never, registry);
    const out: Record<string, unknown> = { practice: {} as Record<string, unknown> };
    for (const [domain, dir] of Object.entries(corpus.practice)) {
      const stats = await ingestPractice({ jurisdiction: SAMPLE_JURISDICTION, domain, sourceId: "files", dir, sample: true }, ingestDeps);
      (out.practice as Record<string, unknown>)[domain] = stats;
      log(domain, stats);
    }
    out.legislation = await ingestLegislation(
      { jurisdiction: SAMPLE_JURISDICTION, sourceId: "consultant", dir: corpus.legislation, sample: true },
      ingestDeps as never,
    );
    log("legislation", out.legislation);
    out.decisions = corpus.decisions;
    return out;
  } finally {
    await rm(root, { recursive: true, force: true });
    await closePglite?.();
  }
}

/** Failures in the results of runIngestCli: the `errors` lists of all its steps. */
export function countImportErrors(result: unknown): number {
  if (typeof result !== "object" || result === null) return 0;
  return Object.entries(result).reduce((n, [key, value]) => n + (key === "errors" && Array.isArray(value) ? value.length : countImportErrors(value)), 0);
}

/** Runs the CLI; returns the result per step. Exported for tests (PGlite + fakes). */
export async function runIngestCli(argv: string[], deps: IngestCliDeps = {}): Promise<Record<string, unknown>> {
  const { values } = parseArgs({
    args: argv,
    options: {
      j: { type: "string" },
      d: { type: "string" },
      source: { type: "string" },
      dir: { type: "string" },
      limit: { type: "string" },
      legislation: { type: "boolean", default: false },
      embed: { type: "boolean", default: false },
      extract: { type: "boolean", default: false },
      sample: { type: "boolean", default: false },
    },
  });
  const log = deps.log ?? console.log;
  if (values.sample) {
    if (values.embed || values.extract) throw new Error("--sample only imports (it must not need an LLM or embedder): drop --embed/--extract");
    return runSample(deps, log);
  }
  if (!values.j) throw new Error("--j <jurisdiction> is required");
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new Error("--limit must be a positive integer");
  const registry = deps.registry ?? getRegistry();
  registry.jurisdiction(values.j);
  if (!values.legislation) {
    if (!values.d) throw new Error("--d <domain> is required");
    registry.domain(values.d);
  }
  if (values.extract && (values.legislation || !values.d)) throw new Error("--extract needs --d <domain> and practice (not --legislation)");

  const out: Record<string, unknown> = {};
  const ingestDeps = deps.db || deps.registry ? { db: deps.db, registry: deps.registry } : undefined;
  if (values.legislation) {
    out.ingest = await ingestLegislation(
      { jurisdiction: values.j, sourceId: values.source, dir: values.dir, limit },
      ingestDeps as never,
    );
  } else {
    out.ingest = await ingestPractice(
      { jurisdiction: values.j, domain: values.d!, sourceId: values.source, dir: values.dir, limit },
      ingestDeps,
    );
  }
  log(out.ingest);
  if (values.embed) {
    out.embed = await embedChunks(
      { jurisdiction: values.j, domain: values.d },
      deps.db || deps.embedder ? { db: deps.db as never, embedder: deps.embedder } : {},
    );
    log(out.embed);
  }
  if (values.extract) {
    out.extract = await extractMissingCards(
      { jurisdiction: values.j, domain: values.d!, limit },
      { db: deps.db as never, llm: deps.llm, registry: deps.registry },
    );
    log(out.extract);
  }
  return out;
}

if (process.argv[1]?.endsWith("ingest.ts")) {
  loadEnv();
  runIngestCli(process.argv.slice(2))
    .then((result) => {
      const errors = countImportErrors(result);
      if (errors === 0) return;
      console.error(`Import finished with ${errors} error(s), see "errors" above`);
      process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}
