/**
 * Job names and payloads of the pg-boss queue. The worker (index.ts) registers a handler per job;
 * producers (API, CLI) enqueue with `enqueue()`.
 *
 * Idempotency: handlers only touch what is missing (content_hash dedup in ingest, `embedding IS NULL`
 * in the backfill, decisions without a finished card in extraction), and the batch queues use the `exclusive`
 * policy with a payload-derived singletonKey, so re-sending the same payload while one is queued/active
 * does not create a second job.
 */
import type { PgBoss, Queue } from "pg-boss";

type QueueOptions = Omit<Queue, "name">;
import type { Embedder } from "@/core/retrieval";
import { embedChunks } from "@/core/retrieval";
import { extractCard, labelOutcome, type ExtractDb, type ExtractDeps } from "@/core/extract";
import { ingestLegislation, ingestPractice, type AnyDb, type LegislationDb } from "@/core/ingest";
import type { LlmClient } from "@/core/llm";
import { getRegistry, type PluginRegistry } from "@/plugins/registry";
import { answerOnce, extractMissingCards, payloadKey, setupReason, type AnswerOnceDeps } from "./tasks";

export interface JobPayloads {
  /** `sourceId` is required: a jurisdiction may have several sources and some of them use the network. */
  "ingest.legislation": { jurisdiction: string; sourceId: string; dir?: string; since?: string; limit?: number };
  "ingest.practice": {
    jurisdiction: string;
    domain: string;
    sourceId?: string;
    dir?: string;
    since?: string;
    limit?: number;
  };
  /** Embeds chunks with `embedding IS NULL` (all, or filtered by jurisdiction/domain, up to `limit`). */
  "embed.backfill": { jurisdiction?: string; domain?: string; limit?: number; batchSize?: number };
  /** extractCard (+ outcome labelling) for decisions of the domain without a finished card, up to `limit`. */
  "extract.cards": { jurisdiction: string; domain: string; limit?: number };
  "extract.card": { decisionId: string };
  "label.outcome": { cardId: string };
  "report.answer": { queryId: string };
}

export type JobName = keyof JobPayloads;

type Handlers = { [K in JobName]: (data: JobPayloads[K]) => Promise<unknown> };

/** Injection points for tests; defaults are the app's DB, registry, LLM and embedder. */
export interface JobDeps {
  db?: AnyDb;
  registry?: PluginRegistry;
  llm?: LlmClient;
  embedder?: Embedder;
  /** Replaces the report pipeline of report.answer (tests). */
  answer?: AnswerOnceDeps["answer"];
}

const toDate = (s?: string) => (s ? new Date(s) : undefined);

/** A job never picks a legislation source on its own: checked when it is enqueued and again when it runs. */
function assertLegislationSource({ jurisdiction, sourceId }: JobPayloads["ingest.legislation"], registry = getRegistry()): void {
  const known = registry.jurisdiction(jurisdiction).legislation.map((s) => s.id);
  if (sourceId && known.includes(sourceId)) return;
  const got = sourceId ? `unknown "${sourceId}"` : "none";
  throw new Error(`ingest.legislation: the payload needs a sourceId of "${jurisdiction}", got ${got}; available: ${known.join(", ") || "none"}`);
}

/** How many errors of an import are repeated in the log and the failure message; the job result has all. */
const SHOWN_ERRORS = 20;

/**
 * Errors of single documents stay in the job result and the log: repeating the whole job would not fix them.
 * A run in which nothing was imported fails the job.
 */
function checkImport<S extends { errors: { ref: string; error: string }[] }>(job: JobName, stats: S, imported: number): S {
  const total = stats.errors.length;
  if (total === 0) return stats;
  const shown = stats.errors.slice(0, SHOWN_ERRORS).map((e) => `${e.ref}: ${e.error}`);
  if (total > SHOWN_ERRORS) shown.push(`and ${total - SHOWN_ERRORS} more`);
  const list = shown.join("\n  ");
  if (imported === 0) throw new Error(`${job}: nothing imported, ${total} error(s):\n  ${list}`);
  console.warn(`${job}: imported with ${total} error(s):\n  ${list}`);
  return stats;
}

export function createHandlers(deps: JobDeps = {}): Handlers {
  const ingestDeps = deps.db || deps.registry ? { db: deps.db, registry: deps.registry } : undefined;
  const extractDeps: ExtractDeps = { db: deps.db as unknown as ExtractDb, llm: deps.llm, registry: deps.registry };
  /** Single-card jobs: a setup problem must reach the log, not only the job row. */
  const reported = async <T extends { setupProblem?: string }>(job: JobName, run: Promise<T>): Promise<T> => {
    try {
      const result = await run;
      if (result.setupProblem) console.error(`${job}: ${result.setupProblem}`);
      return result;
    } catch (err) {
      const reason = await setupReason(err, extractDeps);
      if (reason) console.error(`${job}: ${reason}`);
      throw err;
    }
  };
  return {
    "ingest.legislation": async (d) => {
      assertLegislationSource(d, deps.registry);
      const stats = await ingestLegislation({ ...d, since: toDate(d.since) }, { db: deps.db as unknown as LegislationDb, registry: deps.registry });
      return checkImport("ingest.legislation", stats, stats.acts);
    },
    "ingest.practice": async (d) => {
      const stats = await ingestPractice({ ...d, since: toDate(d.since) }, ingestDeps);
      return checkImport("ingest.practice", stats, stats.inserted + stats.duplicates);
    },
    "embed.backfill": (d) =>
      embedChunks(d, deps.db || deps.embedder ? { db: deps.db as never, embedder: deps.embedder } : {}),
    "extract.cards": async (d) => {
      const res = await extractMissingCards(d, extractDeps);
      // fail the job so that pg-boss repeats it later; finished cards are skipped then
      if (res.unavailable > 0) throw new Error(`extract.cards: council unavailable for ${res.unavailable} of ${res.attempted} decisions`);
      return res;
    },
    "extract.card": (d) => reported("extract.card", extractCard(d.decisionId, extractDeps)),
    "label.outcome": (d) => reported("label.outcome", labelOutcome(d.cardId, extractDeps)),
    "report.answer": (d) =>
      answerOnce(d.queryId, {
        ...(deps.db ? { db: deps.db as unknown as ExtractDb } : {}),
        ...(deps.llm ? { llm: deps.llm } : {}),
        ...(deps.registry ? { registry: deps.registry } : {}),
        answer: deps.answer,
      }),
  };
}

export const handlers: Handlers = createHandlers();

export const jobNames = Object.keys(handlers) as JobName[];

const BATCH: QueueOptions = {
  policy: "exclusive",
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 600,
  expireInSeconds: 6 * 3600,
};

/** Queue settings per job; the long batch jobs retry with exponential backoff and are deduplicated. */
export const queueOptions: Partial<Record<JobName, QueueOptions>> = {
  "ingest.legislation": BATCH,
  "ingest.practice": BATCH,
  "embed.backfill": BATCH,
  "extract.cards": BATCH,
  "extract.card": { retryLimit: 3, retryDelay: 15, retryBackoff: true },
  "label.outcome": { retryLimit: 3, retryDelay: 15, retryBackoff: true },
  // exclusive + payload singletonKey (enqueue): the same query is never queued/active twice.
  // The retries outlast a foreign lease of the draft (a busy draft fails the job); a failing pipeline
  // itself is run at most twice (answerOnce). The heartbeat hands over the job of a killed worker early.
  "report.answer": {
    policy: "exclusive",
    retryLimit: 10,
    retryDelay: 30,
    retryBackoff: true,
    retryDelayMax: 300,
    heartbeatSeconds: 60,
    expireInSeconds: 3600,
  },
};

/** The subset of PgBoss used for registration (so tests can pass a fake). */
export interface BossRegistrar {
  createQueue(name: string, options?: QueueOptions): Promise<unknown>;
  updateQueue?(name: string, options: Omit<QueueOptions, "policy">): Promise<unknown>;
  work<T>(name: string, handler: (jobs: { data: T }[]) => Promise<unknown>): Promise<unknown>;
}

/** Creates every queue (with its options) and subscribes the handler. */
export async function registerJobs(boss: BossRegistrar, h: Handlers = handlers): Promise<JobName[]> {
  const names = Object.keys(h) as JobName[];
  for (const name of names) {
    await boss.createQueue(name, queueOptions[name]);
    // createQueue leaves an existing queue as it is; the policy is the one option that cannot change
    const { policy: _policy, ...changeable } = queueOptions[name] ?? {};
    if (Object.keys(changeable).length > 0) await boss.updateQueue?.(name, changeable);
    await boss.work<JobPayloads[JobName]>(name, async (jobs) => {
      // the returned value becomes the output of the job in pg-boss (a batch is one job)
      let output: unknown;
      for (const job of jobs) output = await (h[name] as (d: JobPayloads[JobName]) => Promise<unknown>)(job.data);
      return output;
    });
  }
  return names;
}

/** Enqueues a job; the same payload is not queued twice while one is queued/active (singletonKey). */
export async function enqueue<K extends JobName>(boss: PgBoss, name: K, data: JobPayloads[K], registry?: PluginRegistry): Promise<string | null> {
  if (name === "ingest.legislation") assertLegislationSource(data as JobPayloads["ingest.legislation"], registry);
  return boss.send(name, data, queueOptions[name]?.policy ? { singletonKey: payloadKey(name, data) } : {});
}
