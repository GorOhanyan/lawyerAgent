import { randomUUID } from "node:crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { dbOf, type AnalyticsDeps } from "@/core/analytics";
import { schema } from "@/core/db";
import type { Report } from "@/core/types";
import type { ReportStage } from "./index";

export interface DraftReport {
  reportId: string;
  status: "draft" | "verified" | "flagged";
  reused: boolean;
}

/** Lease of a caller that renews it only between stages; a caller with a heartbeat passes a shorter one. */
const LEASE_MS = 15 * 60 * 1000;
const leaseUntil = (now: Date, leaseMs: number) => new Date(now.getTime() + leaseMs).toISOString();
const ownerJson = sql`${schema.reports.verification} #>> '{progress,owner}'`;
const leaseJson = sql`${schema.reports.verification} #>> '{progress,lease_until}'`;

/** The draft as long as `owner` holds it (no owner: as long as nobody does). */
const ownedDraft = (reportId: string, owner?: string) =>
  and(eq(schema.reports.id, reportId), eq(schema.reports.status, "draft"), owner ? sql`${ownerJson} = ${owner}` : sql`${ownerJson} is null`);

function pendingReport(row: { text: string; jurisdiction: string; domain: string }): Report {
  return {
    query: row.text,
    jurisdiction: row.jurisdiction,
    domain: row.domain,
    scenarios: [],
    uncovered_scenarios: [],
    limitations: {
      checked: 0,
      relevant: 0,
      period: { from: null, to: null },
      regions: [],
      instances: [],
      missing_sources: [],
      low_data: [],
      notes: ["Справка ещё строится."],
    },
    claims: [],
  };
}

/** Returns the current non-failed report or creates the draft polled by the UI. */
export async function ensureDraftReport(queryId: string, deps: AnalyticsDeps = {}): Promise<DraftReport> {
  const db = dbOf(deps);
  const [existing] = await db
    .select({ id: schema.reports.id, status: schema.reports.status })
    .from(schema.reports)
    .where(eq(schema.reports.queryId, queryId))
    .orderBy(desc(schema.reports.createdAt))
    .limit(1);
  if (existing && existing.status !== "failed") return { reportId: existing.id, status: existing.status, reused: true };

  const [query] = await db.select().from(schema.queries).where(eq(schema.queries.id, queryId));
  if (!query) throw new Error(`report draft: query ${queryId} not found`);
  const values = {
    id: queryId,
    queryId,
    jurisdiction: query.jurisdiction,
    domain: query.domain,
    report: pendingReport(query) as unknown as Record<string, unknown>,
    status: "draft" as const,
    text: null,
    costUsd: null,
    verification: { progress: { stage: "queued", updated_at: new Date().toISOString() } },
  };
  const [draft] = await db.insert(schema.reports).values(values).onConflictDoNothing().returning({ id: schema.reports.id });
  if (draft) return { reportId: draft.id, status: "draft", reused: false };

  const [current] = await db.select({ id: schema.reports.id, status: schema.reports.status }).from(schema.reports).where(eq(schema.reports.id, queryId));
  if (!current) throw new Error(`report draft: could not save query ${queryId}`);
  if (current.status !== "failed") return { reportId: current.id, status: current.status, reused: true };
  await db.update(schema.reports).set(values).where(eq(schema.reports.id, current.id));
  return { reportId: current.id, status: "draft", reused: false };
}

/** Atomically gives one worker/MCP call ownership of the draft; other callers never run a duplicate pipeline. */
export async function claimReport(reportId: string, deps: AnalyticsDeps = {}, owner: string = randomUUID(), leaseMs = LEASE_MS): Promise<string | null> {
  const now = new Date();
  const progress = {
    stage: "queued",
    owner,
    lease_until: leaseUntil(now, leaseMs),
    updated_at: now.toISOString(),
  };
  const [claimed] = await dbOf(deps)
    .update(schema.reports)
    .set({ verification: { progress } })
    .where(
      and(
        eq(schema.reports.id, reportId),
        eq(schema.reports.status, "draft"),
        or(sql`${ownerJson} is null`, sql`${ownerJson} = ${owner}`, sql`${leaseJson} <= ${now.toISOString()}`),
      ),
    )
    .returning({ id: schema.reports.id });
  return claimed ? owner : null;
}

/** Extends the lease of a running pipeline; does nothing once the draft is finished or has another owner. */
export async function renewReportLease(reportId: string, owner: string, leaseMs: number, deps: AnalyticsDeps = {}): Promise<void> {
  await dbOf(deps)
    .update(schema.reports)
    .set({ verification: sql`jsonb_set(${schema.reports.verification}, '{progress,lease_until}', to_jsonb(${leaseUntil(new Date(), leaseMs)}::text))` })
    .where(ownedDraft(reportId, owner));
}

/** Gives an unfinished draft back, so that the next run takes it at once (the worker is stopping). */
export async function releaseReport(reportId: string, owner: string, deps: AnalyticsDeps = {}): Promise<void> {
  await dbOf(deps)
    .update(schema.reports)
    .set({ verification: { progress: { stage: "queued", updated_at: new Date().toISOString() } } })
    .where(ownedDraft(reportId, owner));
}

export async function updateReportProgress(reportId: string, stage: ReportStage, deps: AnalyticsDeps = {}, message?: string, owner?: string, leaseMs = LEASE_MS): Promise<void> {
  const now = new Date();
  await dbOf(deps)
    .update(schema.reports)
    .set({
      verification: {
        progress: {
          stage,
          updated_at: now.toISOString(),
          ...(message ? { message } : {}),
          ...(owner ? { owner, lease_until: leaseUntil(now, leaseMs) } : {}),
        },
      },
    })
    .where(ownedDraft(reportId, owner));
}

/**
 * Only the owner (or an unclaimed queued draft) can fail; another request cannot overwrite completed work.
 * Returns false if the draft was not this caller's to fail.
 */
export async function markReportFailed(reportId: string, deps: AnalyticsDeps = {}, owner?: string): Promise<boolean> {
  const failed = await dbOf(deps)
    .update(schema.reports)
    .set({
      status: "failed",
      text: null,
      verification: {
        progress: {
          stage: "failed",
          updated_at: new Date().toISOString(),
          message: "Не удалось построить справку. Проверьте подключение модели и воркер, затем повторите запрос.",
        },
      },
    })
    .where(ownedDraft(reportId, owner))
    .returning({ id: schema.reports.id });
  return failed.length > 0;
}
