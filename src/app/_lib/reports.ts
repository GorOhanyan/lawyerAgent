/** Query -> report glue for the web API, the chat and MCP. Business logic stays in src/core (answerQuery). */
import { createHash } from "node:crypto";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { dbOf } from "@/core/analytics";
import { schema } from "@/core/db";
import { answerQuery, type AnswerDeps, type ReportStage } from "@/core/synthesis";
import { claimReport, ensureDraftReport, markReportFailed, updateReportProgress } from "@/core/synthesis/progress";
import { DomainSlug, InstanceLevel, JurisdictionCode, Report, type QueryFilters } from "@/core/types";
import { getRegistry } from "@/plugins/registry";
import { llmConfigured } from "./corpus";
import { UserError } from "./http";
import { enqueueReportAnswer, isLocalQueue } from "./queue";

export const MAX_BODY_BYTES = 100 * 1024;
export const MAX_FILTER_ITEMS = 50;
export const MAX_REGION_CHARS = 200;

export const QueryRequest = z
  .object({
    text: z.string().trim().min(3, "Вопрос слишком короткий").max(4000),
    jurisdiction: JurisdictionCode,
    domain: DomainSlug,
    period_from: z.string().date().optional(),
    period_to: z.string().date().optional(),
    instances: z.array(InstanceLevel).max(MAX_FILTER_ITEMS).optional(),
    regions: z.array(z.string().trim().min(1).max(MAX_REGION_CHARS)).max(MAX_FILTER_ITEMS).optional(),
  })
  .refine((v) => !v.period_from || !v.period_to || v.period_from <= v.period_to, {
    message: "period_from позже period_to",
    path: ["period_from"],
  });
export type QueryRequest = z.infer<typeof QueryRequest>;

export interface ReportDeps extends AnswerDeps {
  /** Replaces the whole synchronous pipeline (MCP and tests). */
  answer?: (queryId: string, deps: AnswerDeps) => Promise<{ reportId: string }>;
  /** Replaces the pg-boss producer in tests. */
  enqueue?: (queryId: string) => Promise<unknown>;
}

export interface StoredReport {
  report_id: string;
  query_id: string;
  status: "draft" | "verified" | "flagged" | "failed";
  report: Report;
  /** Markdown text of the справка (synthesis output). */
  text: string | null;
  verification: Record<string, unknown> | null;
  outcome_labels: Record<string, string>;
  created_at: string;
}

export interface QueryStatus {
  query_id: string;
  report_id: string | null;
  status: "queued" | "processing" | "completed" | "failed";
  stage: ReportStage;
  report_status?: StoredReport["status"];
  message?: string;
}

export class UnknownScopeError extends UserError {}

export function assertKnownScope(jurisdiction: string, domain: string, deps: Pick<AnswerDeps, "registry"> = {}): void {
  const registry = deps.registry ?? getRegistry();
  try {
    registry.jurisdiction(jurisdiction);
    registry.domain(domain);
  } catch (e) {
    throw new UnknownScopeError(e instanceof Error ? e.message : String(e));
  }
}

export function toFilters(input: Pick<QueryRequest, "jurisdiction" | "domain" | "period_from" | "period_to" | "instances" | "regions">): QueryFilters {
  const { period_from, period_to } = input;
  return {
    jurisdiction: input.jurisdiction,
    domain: input.domain,
    ...(period_from || period_to ? { period: { from: period_from ?? null, to: period_to ?? null } } : {}),
    ...(input.instances?.length ? { instances: input.instances } : {}),
    ...(input.regions?.length ? { regions: input.regions } : {}),
  };
}

function outcomeLabels(domain: string, deps: Pick<AnswerDeps, "registry">): Record<string, string> {
  try {
    return Object.fromEntries((deps.registry ?? getRegistry()).domain(domain).outcomes.outcomes.map((o) => [o.code, o.label]));
  } catch {
    return {};
  }
}

export async function loadReport(id: string, deps: AnswerDeps = {}): Promise<StoredReport | null> {
  if (!z.string().uuid().safeParse(id).success) return null;
  const [row] = await dbOf(deps).select().from(schema.reports).where(eq(schema.reports.id, id));
  if (!row) return null;
  return {
    report_id: row.id,
    query_id: row.queryId,
    status: row.status,
    report: Report.parse(row.report),
    text: row.text,
    verification: row.verification,
    outcome_labels: outcomeLabels(row.domain, deps),
    created_at: row.createdAt.toISOString(),
  };
}

/** Stable UUID: the same text + filters cannot create concurrent duplicate queries or reports. */
export function queryIdFor(input: QueryRequest): string {
  const canonical = JSON.stringify({ text: input.text, filters: toFilters(input) });
  const hash = createHash("sha256").update(canonical).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** How many of the queries would start a new paid report: they have none yet, or the last one failed. */
export async function countNewReports(inputs: QueryRequest[], deps: AnswerDeps = {}): Promise<number> {
  if (inputs.length === 0) return 0;
  const ids = inputs.map(queryIdFor);
  const rows = await dbOf(deps)
    .select({ queryId: schema.reports.queryId, status: schema.reports.status })
    .from(schema.reports)
    .where(inArray(schema.reports.queryId, ids))
    .orderBy(asc(schema.reports.createdAt));
  const latest = new Map(rows.map((r) => [r.queryId, r.status]));
  return ids.filter((id) => (latest.get(id) ?? "failed") === "failed").length;
}

async function storeQuery(input: QueryRequest, channel: "web" | "api" | "mcp", deps: ReportDeps): Promise<string> {
  const id = queryIdFor(input);
  const filters = toFilters(input);
  await dbOf(deps)
    .insert(schema.queries)
    .values({ id, jurisdiction: input.jurisdiction, domain: input.domain, text: input.text, filters: filters as unknown as Record<string, unknown>, channel })
    .onConflictDoNothing();
  return id;
}

function progressOf(verification: Record<string, unknown> | null): { stage?: ReportStage; message?: string } {
  const progress = verification?.progress;
  if (!progress || typeof progress !== "object") return {};
  const value = progress as { stage?: unknown; message?: unknown };
  return { stage: value.stage as ReportStage | undefined, message: typeof value.message === "string" ? value.message : undefined };
}

/** A queued draft that nobody has claimed for this long was lost in a restart. */
const UNCLAIMED_MS = 5 * 60 * 1000;

function isAbandoned(row: { verification: Record<string, unknown> | null; createdAt: Date }, now = Date.now()): boolean {
  const progress = (row.verification?.progress ?? {}) as { lease_until?: string; updated_at?: string };
  if (progress.lease_until) return Date.parse(progress.lease_until) <= now;
  return (progress.updated_at ? Date.parse(progress.updated_at) : row.createdAt.getTime()) <= now - UNCLAIMED_MS;
}

/**
 * Restarts a draft whose process is gone. Only for the embedded database: pg-boss retries its jobs itself.
 * Repeated polls are harmless: enqueueReportAnswer folds them, and the restarted run renews the lease.
 */
async function resumeDraft(queryId: string, deps: ReportDeps): Promise<void> {
  try {
    if (deps.enqueue) await deps.enqueue(queryId);
    else if (llmConfigured() && isLocalQueue()) await enqueueReportAnswer(queryId);
  } catch (error) {
    console.error(`could not resume the report of query ${queryId}`, error);
  }
}

/** Status for polling; `resume: false` when the caller has just queued the draft itself. */
export async function loadQueryStatus(id: string, deps: ReportDeps = {}, { resume = true } = {}): Promise<QueryStatus | null> {
  if (!z.string().uuid().safeParse(id).success) return null;
  const db = dbOf(deps);
  const [query] = await db.select({ id: schema.queries.id }).from(schema.queries).where(eq(schema.queries.id, id));
  if (!query) return null;
  const [report] = await db.select().from(schema.reports).where(eq(schema.reports.queryId, id)).orderBy(desc(schema.reports.createdAt)).limit(1);
  if (!report) return { query_id: id, report_id: null, status: "queued", stage: "queued" };
  const progress = progressOf(report.verification);
  if (report.status === "failed") {
    return { query_id: id, report_id: report.id, status: "failed", stage: "failed", report_status: "failed", message: progress.message ?? "Не удалось построить справку. Повторите запрос." };
  }
  if (report.status === "verified" || report.status === "flagged") {
    return { query_id: id, report_id: report.id, status: "completed", stage: "done", report_status: report.status };
  }
  if (resume && isAbandoned(report)) await resumeDraft(id, deps);
  const stage = progress.stage ?? "queued";
  return { query_id: id, report_id: report.id, status: stage === "queued" ? "queued" : "processing", stage, report_status: "draft", ...(progress.message ? { message: progress.message } : {}) };
}

/** Web API: store a draft and return immediately; report.answer does the expensive work. */
export async function enqueueQuery(input: QueryRequest, channel: "web" | "api", deps: ReportDeps = {}): Promise<QueryStatus> {
  assertKnownScope(input.jurisdiction, input.domain, deps);
  const queryId = await storeQuery(input, channel, deps);
  const draft = await ensureDraftReport(queryId, deps);
  if (draft.status === "draft") {
    // A concurrent producer may already have queued the shared draft; never fail it from this request.
    await (deps.enqueue ?? enqueueReportAnswer)(queryId);
  }
  const status = await loadQueryStatus(queryId, deps, { resume: false });
  if (!status) throw new Error(`query ${queryId} was not saved`);
  return status;
}

async function waitForReport(reportId: string, deps: ReportDeps): Promise<StoredReport> {
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    const stored = await loadReport(reportId, deps);
    if (stored?.status === "failed") throw new UserError("Не удалось построить справку. Повторите запрос.");
    if (stored && stored.status !== "draft") return stored;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new UserError("Справка всё ещё строится другим процессом. Повторите запрос позже.");
}

/** Synchronous MCP path: one pipeline owner; concurrent callers wait for the same report. */
export async function runQuery(input: QueryRequest, channel: "web" | "api" | "mcp", deps: ReportDeps = {}): Promise<StoredReport> {
  assertKnownScope(input.jurisdiction, input.domain, deps);
  const queryId = await storeQuery(input, channel, deps);
  const draft = await ensureDraftReport(queryId, deps);
  let reportId = draft.reportId;
  if (draft.status === "draft") {
    const owner = await claimReport(reportId, deps);
    if (!owner) return waitForReport(reportId, deps);
    try {
      const result = await (deps.answer ?? answerQuery)(queryId, {
        ...deps,
        reportOwner: owner,
        onProgress: async (stage) => {
          await deps.onProgress?.(stage);
          await updateReportProgress(draft.reportId, stage, deps, undefined, owner);
        },
      });
      reportId = result.reportId;
      if (reportId !== draft.reportId) await dbOf(deps).delete(schema.reports).where(eq(schema.reports.id, draft.reportId));
    } catch (error) {
      await markReportFailed(draft.reportId, deps, owner);
      throw error;
    }
  }
  const stored = await loadReport(reportId, deps);
  if (!stored) throw new Error(`report ${reportId} was not saved`);
  if (stored.status === "failed") throw new UserError("Не удалось построить справку. Повторите запрос.");
  return stored;
}
