/** Loads cards (+ decision data and verbatim factor quotes) from the database. */
import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "@/core/db";
import type { ExtractDb } from "@/core/extract";
import type { AnalyticsDeps, LoadedCard } from "./types";

const { caseCards, cardFactors, decisions } = schema;

export const dbOf = (deps: AnalyticsDeps): ExtractDb => deps.db ?? (getDb() as unknown as ExtractDb);

/** Loads cards by id; if ids is empty returns []. Filtering by jurisdiction/domain is the caller's job (see loadCardsForDecisions). */
export async function loadCards(cardIds: string[], deps: AnalyticsDeps = {}): Promise<LoadedCard[]> {
  if (cardIds.length === 0) return [];
  return load(deps, inArray(caseCards.id, cardIds));
}

/** Cards of the given decisions inside one jurisdiction/domain (rule 7), latest schema version per decision. */
export async function loadCardsForDecisions(
  decisionIds: string[],
  scope: { jurisdiction: string; domain: string },
  deps: AnalyticsDeps = {},
): Promise<LoadedCard[]> {
  if (decisionIds.length === 0) return [];
  const cards = await load(
    deps,
    and(
      inArray(caseCards.decisionId, decisionIds),
      eq(caseCards.jurisdiction, scope.jurisdiction),
      eq(caseCards.domain, scope.domain),
    )!,
    true,
  );
  return cards;
}

async function load(deps: AnalyticsDeps, where: ReturnType<typeof and>, latestOnly = false): Promise<LoadedCard[]> {
  const db = dbOf(deps);
  const rows = await db
    .select({
      cardId: caseCards.id,
      decisionId: caseCards.decisionId,
      cardGroup: caseCards.caseGroupId,
      decisionGroup: decisions.caseGroupId,
      finalOutcome: caseCards.finalOutcome,
      outcome: caseCards.outcome,
      labelStatus: caseCards.labelStatus,
      version: caseCards.schemaVersion,
      data: caseCards.data,
      court: decisions.court,
      caseNumber: decisions.caseNumber,
      decisionDate: decisions.decisionDate,
      url: decisions.url,
      region: decisions.region,
      instance: decisions.instance,
      text: decisions.text,
    })
    .from(caseCards)
    .innerJoin(decisions, eq(decisions.id, caseCards.decisionId))
    .where(where);

  let kept = rows;
  if (latestOnly) {
    const best = new Map<string, number>();
    for (const r of rows) best.set(r.decisionId, Math.max(best.get(r.decisionId) ?? 0, r.version));
    kept = rows.filter((r) => r.version === best.get(r.decisionId));
  }
  if (kept.length === 0) return [];

  const factors = await db
    .select()
    .from(cardFactors)
    .where(inArray(cardFactors.cardId, kept.map((r) => r.cardId)));
  const byCard = new Map<string, typeof factors>();
  for (const f of factors) byCard.set(f.cardId, [...(byCard.get(f.cardId) ?? []), f]);

  return kept.map((r) => {
    const fs = byCard.get(r.cardId) ?? [];
    return {
      cardId: r.cardId,
      decisionId: r.decisionId,
      caseGroupId: r.cardGroup ?? r.decisionGroup ?? r.decisionId,
      finalOutcome: r.finalOutcome,
      labelStatus: r.labelStatus,
      factors: [...new Set(fs.map((f) => f.factor))],
      summary: typeof r.data.summary === "string" ? r.data.summary : "",
      court: r.court,
      caseNumber: r.caseNumber,
      decisionDate: r.decisionDate,
      url: r.url,
      region: r.region,
      instance: r.instance,
      quotes: fs.map((f) => ({ factor: f.factor, quote: f.quote, start: f.startOffset, end: f.endOffset })),
      text: r.text,
    };
  });
}
