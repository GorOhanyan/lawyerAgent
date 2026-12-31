/** Case lookups for MCP tools and the case page (DB access through core modules / the shared schema). */
import { and, desc, eq, inArray } from "drizzle-orm";
import { dbOf } from "@/core/analytics";
import { schema } from "@/core/db";
import { hybridSearch, type SearchDeps } from "@/core/retrieval";
import type { AnalyticsDeps } from "@/core/analytics";
import { UserError } from "./http";

export type CaseDeps = AnalyticsDeps & SearchDeps;

export interface CaseHit {
  case_id: string;
  court: string;
  case_number: string;
  decision_date: string;
  score: number;
}

/** Hybrid search restricted to jurisdiction + domain; metadata of every hit comes from decisions. */
export async function searchCaseHits(
  args: { query: string; jurisdiction: string; domain: string; limit: number },
  deps: CaseDeps = {},
): Promise<CaseHit[]> {
  const hits = await hybridSearch(args.query, { jurisdiction: args.jurisdiction, domain: args.domain }, { limit: args.limit }, { ...deps, db: deps.db as SearchDeps["db"] });
  if (hits.length === 0) return [];
  const rows = await dbOf(deps)
    .select({ id: schema.decisions.id, court: schema.decisions.court, caseNumber: schema.decisions.caseNumber, date: schema.decisions.decisionDate })
    .from(schema.decisions)
    .where(inArray(schema.decisions.id, hits.map((h) => h.decisionId)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return hits.flatMap((h) => {
    const r = byId.get(h.decisionId);
    return r ? [{ case_id: r.id, court: r.court, case_number: r.caseNumber, decision_date: r.date, score: h.score }] : [];
  });
}

/** Decision with its (latest-schema) card and factor quotes; null if unknown. */
export async function loadCase(caseId: string, deps: AnalyticsDeps = {}) {
  const db = dbOf(deps);
  const [d] = await db.select().from(schema.decisions).where(eq(schema.decisions.id, caseId));
  if (!d) return null;
  const [card] = await db.select().from(schema.caseCards).where(eq(schema.caseCards.decisionId, caseId)).orderBy(desc(schema.caseCards.schemaVersion)).limit(1);
  const factors = card
    ? await db.select().from(schema.cardFactors).where(and(eq(schema.cardFactors.cardId, card.id)))
    : [];
  return { decision: d, card: card ?? null, factors };
}

export async function getCaseRecord(caseId: string, deps: AnalyticsDeps = {}): Promise<Record<string, unknown>> {
  const c = await loadCase(caseId, deps);
  if (!c) throw new UserError(`Дело ${caseId} не найдено`);
  const { decision: d, card, factors } = c;
  return {
    case_id: d.id,
    jurisdiction: d.jurisdiction,
    domain: d.domain,
    court: d.court,
    instance: d.instance,
    doc_type: d.docType,
    case_number: d.caseNumber,
    decision_date: d.decisionDate,
    region: d.region,
    url: d.url,
    case_group_id: d.caseGroupId,
    card: card
      ? {
          summary: card.data.summary ?? null,
          outcome: card.outcome,
          final_outcome: card.finalOutcome,
          overturned: card.overturned,
          label_status: card.labelStatus,
          topics: card.topics,
          factors: factors.map((f) => ({ factor: f.factor, label: f.label, quote: f.quote, start_offset: f.startOffset, end_offset: f.endOffset })),
        }
      : null,
    text: d.text,
  };
}
