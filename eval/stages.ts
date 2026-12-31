/**
 * Eval stage adapters over the real core modules (retrieval, extraction, analytics, synthesis).
 * Wired by default in eval/run.ts when DATABASE_URL is set; tests inject PGlite + fakes through `deps`.
 */
import { eq, inArray, and } from "drizzle-orm";
import { analyzeQuery, dbOf, parseQuery, reportShares, type AnalyticsDeps } from "@/core/analytics";
import { schema } from "@/core/db";
import { extractCard, labelOutcome, CARD_SCHEMA_VERSION } from "@/core/extract";
import { rankedCaseIds, searchUntilSaturation, type SaturationDeps } from "@/core/retrieval";
import { synthesizeVerified, type SynthDeps } from "@/core/synthesis";
import type { ParsedQuery } from "@/core/types";
import type { AnalyticsStage, EvalStages, ExtractionStage, GoldenItem, RetrievalStage, SynthesisStage } from "./types";

export interface StageDeps extends AnalyticsDeps {
  /** Retrieval overrides: embedder, reranker, expander, judge, db (RetrievalDb) … */
  saturation?: SaturationDeps;
  /** Extra synthesis/verify deps (critic models etc.). */
  synth?: SynthDeps;
}

const parse = (item: GoldenItem, deps: StageDeps): Promise<ParsedQuery> =>
  parseQuery(item.question, { jurisdiction: item.jurisdiction, domain: item.domain }, deps);

async function retrieveCases(item: GoldenItem, deps: StageDeps) {
  const q = await parse(item, deps);
  const { cases, stats } = await searchUntilSaturation(q, { db: deps.db as never, ...deps.saturation });
  return { q, cases, stats };
}

export function createRetrievalStage(deps: StageDeps = {}): RetrievalStage {
  return {
    async retrieve(item, k) {
      return rankedCaseIds((await retrieveCases(item, deps)).cases, k);
    },
  };
}

/**
 * Predicted outcome per case id (decisions.id): reuses an existing card, extracts it otherwise,
 * then re-labels the outcome with the council.
 */
export function createExtractionStage(deps: StageDeps = {}): ExtractionStage {
  return {
    async labelOutcomes(_item, caseIds) {
      const db = dbOf(deps);
      const { caseCards } = schema;
      const out: Record<string, string> = {};
      if (caseIds.length === 0) return out;
      const existing = await db
        .select({ id: caseCards.id, decisionId: caseCards.decisionId })
        .from(caseCards)
        .where(and(inArray(caseCards.decisionId, caseIds), eq(caseCards.schemaVersion, CARD_SCHEMA_VERSION)));
      const cardOf = new Map(existing.map((r) => [r.decisionId, r.id]));
      for (const id of caseIds) {
        const cardId = cardOf.get(id) ?? (await extractCard(id, deps)).cardId;
        const { outcome } = await labelOutcome(cardId, deps);
        if (outcome) out[id] = outcome;
      }
      return out;
    },
  };
}

async function analyze(item: GoldenItem, deps: StageDeps) {
  const { q, cases, stats } = await retrieveCases(item, deps);
  const { report } = await analyzeQuery({ q, decisionIds: cases.map((c) => c.decisionId), checked: stats.checked }, deps);
  return report;
}

export function createAnalyticsStage(deps: StageDeps = {}): AnalyticsStage {
  return {
    async shares(item) {
      return reportShares(await analyze(item, deps));
    },
  };
}

export function createSynthesisStage(deps: StageDeps = {}): SynthesisStage {
  const decisionText = async (caseId: string): Promise<string | undefined> => {
    const [row] = await dbOf(deps).select({ text: schema.decisions.text }).from(schema.decisions).where(eq(schema.decisions.id, caseId));
    return row?.text;
  };
  return {
    async synthesize(item) {
      const report = await analyze(item, deps);
      const out = await synthesizeVerified(report, { ...deps, decisionText, ...deps.synth });
      return { report: out.report, decisionText };
    },
  };
}

export function createDbStages(deps: StageDeps = {}): EvalStages {
  return {
    retrieval: createRetrievalStage(deps),
    extraction: createExtractionStage(deps),
    analytics: createAnalyticsStage(deps),
    synthesis: createSynthesisStage(deps),
  };
}
