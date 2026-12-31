/**
 * Shared pipeline steps used by both the pg-boss jobs (jobs.ts) and the CLI (scripts/ingest.ts).
 * Every step is idempotent: re-running it only touches what is still missing.
 */
import { and, asc, desc, eq, gt, isNotNull, isNull, ne, notExists, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getDb, schema } from "@/core/db";
import { CARD_SCHEMA_VERSION, extractCard, labelOutcome, type ExtractDb, type ExtractDeps } from "@/core/extract";
import { CouncilSetupError, CouncilUnavailableError, describeSetupError, getLlm, isSetupError } from "@/core/llm";
import { answerQuery, type AnswerDeps } from "@/core/synthesis";
import { claimReport, ensureDraftReport, markReportFailed, releaseReport, renewReportLease, updateReportProgress } from "@/core/synthesis/progress";

export const DEFAULT_EXTRACT_LIMIT = 100;
const PAGE = 50;
const CONCURRENCY = 50;
/** How many attempts without a single success go one by one. */
const SERIAL_ATTEMPTS = 3;

/** What the owner has to fix if `err` is a setup problem of the models of card extraction. */
export async function setupReason(err: unknown, deps: ExtractDeps): Promise<string | undefined> {
  if (err instanceof CouncilSetupError) return err.message;
  // the vote wraps its errors: a bare one comes from the extraction model
  if (!isSetupError(err)) return undefined;
  return describeSetupError(err, (deps.llm ?? (await getLlm())).models.extract, "LLM_EXTRACT_MODEL");
}

export interface ExtractCardsOptions {
  jurisdiction: string;
  domain: string;
  /** Max decisions to attempt in one run (default 100). */
  limit?: number;
}

export interface ExtractCardsResult {
  attempted: number;
  extracted: number;
  errors: { decisionId: string; error: string }[];
  /** How many of the errors are provider outages: those cards stay pending, a later run labels them. */
  unavailable: number;
}

/**
 * extractCard (which also labels the outcome) for decisions of the domain that have no card of the
 * current schema version; a card left `pending` (labeling was interrupted) is only labeled.
 * A cursor over decision ids keeps one failing decision from blocking the batch.
 * A setup problem (key, credits, model id) stops the batch at once and is thrown. The first cards go one by one,
 * the pending ones before the new ones, so that such a problem is met before anything else is paid for.
 * Otherwise throws only when nothing was extracted and everything failed (systemic problem -> pg-boss retries).
 */
export async function extractMissingCards(opts: ExtractCardsOptions, deps: ExtractDeps = {}): Promise<ExtractCardsResult> {
  const db = deps.db ?? (getDb() as unknown as ExtractDb);
  const { decisions, caseCards } = schema;
  const anyCard = alias(caseCards, "any_card");
  const limit = opts.limit ?? DEFAULT_EXTRACT_LIMIT;
  const res: ExtractCardsResult = { attempted: 0, extracted: 0, errors: [], unavailable: 0 };
  let stopped: string | undefined;
  for (const phase of [isNotNull(caseCards.id), isNull(caseCards.id)]) {
    let cursor: string | undefined;
    while (!stopped && res.attempted < limit) {
      const rows = await db
        .select({ id: decisions.id, pendingCardId: caseCards.id })
        .from(decisions)
        .leftJoin(
          caseCards,
          and(eq(caseCards.decisionId, decisions.id), eq(caseCards.schemaVersion, CARD_SCHEMA_VERSION), eq(caseCards.labelStatus, "pending")),
        )
        .where(
          and(
            phase,
            eq(decisions.jurisdiction, opts.jurisdiction),
            eq(decisions.domain, opts.domain),
            cursor ? gt(decisions.id, cursor) : undefined,
            notExists(
              db
                .select({ one: anyCard.id })
                .from(anyCard)
                .where(
                  and(
                    eq(anyCard.decisionId, decisions.id),
                    // a rejected card (any schema version) is final: the decision is not a ruling on the merits
                    or(
                      and(eq(anyCard.schemaVersion, CARD_SCHEMA_VERSION), ne(anyCard.labelStatus, "pending")),
                      eq(anyCard.labelStatus, "rejected"),
                    ),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(decisions.id))
        .limit(Math.min(PAGE, limit - res.attempted));
      if (rows.length === 0) break;
      for (let i = 0; !stopped && i < rows.length; ) {
        const size = res.extracted === 0 && res.attempted < SERIAL_ATTEMPTS ? 1 : CONCURRENCY;
        const batch = rows.slice(i, i + size);
        i += batch.length;
        await Promise.all(
          batch.map(async ({ id, pendingCardId }) => {
            cursor = id;
            res.attempted++;
            try {
              const done = pendingCardId ? await labelOutcome(pendingCardId, deps) : await extractCard(id, deps);
              res.extracted++;
              stopped ??= done.setupProblem;
            } catch (err) {
              if (err instanceof CouncilUnavailableError) res.unavailable++;
              stopped ??= await setupReason(err, deps);
              res.errors.push({ decisionId: id, error: err instanceof Error ? err.message : String(err) });
            }
          }),
        );
      }
    }
  }
  if (stopped) {
    const message = `extract.cards: labeling stopped, ${res.extracted} of ${res.attempted} attempted decisions done: ${stopped}`;
    console.error(message); // pg-boss keeps a failed job's error in the database and prints nothing
    throw new Error(message);
  }
  if (res.attempted > 0 && res.extracted === 0) {
    throw new Error(`extract.cards: all ${res.attempted} attempts failed: ${res.errors[0]?.error}`);
  }
  return res;
}

export interface AnswerOnceDeps extends AnswerDeps {
  /** Replaces the whole pipeline (tests). */
  answer?: (queryId: string, deps: AnswerDeps) => Promise<{ reportId: string }>;
  /** How often the lease of the draft is renewed (tests). */
  heartbeatMs?: number;
}

export interface AnswerOnceResult {
  reportId: string;
  /** The report was already complete. */
  reused: boolean;
  /** The pipeline failed again: the report stays `failed` and the job must not be retried. */
  failed?: boolean;
}

/** Another process is building this report: the job has to be retried, it is not done. */
export class ReportBusyError extends Error {
  constructor(readonly reportId: string) {
    super(`report ${reportId} is leased by another process`);
    this.name = "ReportBusyError";
  }
}

/** Short, so that a killed worker frees its draft soon; renewed while the pipeline runs. */
const LEASE_MS = 2 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;

/** Release callbacks of the drafts this process is building right now. */
const heldLeases = new Set<() => Promise<void>>();

/** Called when the worker stops: unfinished drafts become free for the retried jobs. */
export async function releaseReportLeases(): Promise<void> {
  const results = await Promise.allSettled([...heldLeases].map((release) => release()));
  for (const r of results) if (r.status === "rejected") console.error("report lease release failed", r.reason);
}

/**
 * report.answer: reuses a completed report, processes the existing UI draft otherwise, and records
 * progress in that draft. Concurrent duplicates are folded by the queue's singletonKey.
 */
export async function answerOnce(queryId: string, deps: AnswerOnceDeps = {}): Promise<AnswerOnceResult> {
  const db = deps.db ?? (getDb() as unknown as ExtractDb);
  const [previous] = await db
    .select({ status: schema.reports.status })
    .from(schema.reports)
    .where(eq(schema.reports.queryId, queryId))
    .orderBy(desc(schema.reports.createdAt))
    .limit(1);
  const draft = await ensureDraftReport(queryId, { ...deps, db });
  if (draft.status !== "draft") return { reportId: draft.reportId, reused: true };
  const owner = await claimReport(draft.reportId, { ...deps, db }, undefined, LEASE_MS);
  if (!owner) {
    const current = await ensureDraftReport(queryId, { ...deps, db }); // the other owner may have just finished
    if (current.status !== "draft") return { reportId: current.reportId, reused: true };
    throw new ReportBusyError(draft.reportId);
  }

  const { answer, heartbeatMs = HEARTBEAT_MS, ...rest } = deps;
  const heartbeat = setInterval(() => {
    renewReportLease(draft.reportId, owner, LEASE_MS, { ...deps, db }).catch((error) => console.error("report lease renewal failed", error));
  }, heartbeatMs);
  const release = async () => {
    clearInterval(heartbeat);
    await releaseReport(draft.reportId, owner, { ...deps, db });
  };
  heldLeases.add(release);
  try {
    const { reportId } = await (answer ?? answerQuery)(queryId, {
      ...rest,
      db,
      reportOwner: owner,
      onProgress: async (stage) => {
        await deps.onProgress?.(stage);
        await updateReportProgress(draft.reportId, stage, { ...deps, db }, undefined, owner, LEASE_MS);
      },
    });
    if (reportId !== draft.reportId) await db.delete(schema.reports).where(eq(schema.reports.id, draft.reportId));
    return { reportId, reused: false };
  } catch (error) {
    const marked = await markReportFailed(draft.reportId, { ...deps, db }, owner);
    // A second failure of the same query is final: further retries would only pay for the same calls again.
    if (!marked || previous?.status !== "failed") throw error;
    console.error(`report.answer failed again for query ${queryId}`, error);
    return { reportId: draft.reportId, reused: false, failed: true };
  } finally {
    clearInterval(heartbeat);
    heldLeases.delete(release);
  }
}

/** Stable key of a payload: the same payload -> the same key (object key order does not matter). */
export function payloadKey(name: string, data: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v as object).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, norm(x)]))
        : v;
  return `${name}:${JSON.stringify(norm(data))}`;
}

