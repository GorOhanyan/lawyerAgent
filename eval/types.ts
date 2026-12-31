/** Eval contracts. */
import { z } from "zod";
import type { Report } from "@/core/types";

export const GoldenScenario = z.object({
  /** "s1", "s2", … from the golden file (absent in hand-built items). */
  id: z.string().optional(),
  title: z.string(),
  factors: z.array(z.string()).default([]),
});
export type GoldenScenario = z.infer<typeof GoldenScenario>;

export const GoldenExpected = z.object({
  provisions: z.array(z.string()),
  /** Plenum / Supreme Court review positions. */
  positions: z.array(z.string()),
  scenarios: z.array(GoldenScenario),
  factors: z.array(z.string()),
  /** Case ids a perfect retrieval must find. Not in the golden files yet -> recall@k is not measured. */
  relevantCaseIds: z.array(z.string()).optional(),
  /** Hand-labelled final outcome per case id. Not in the golden files yet -> outcome accuracy is not measured. */
  caseOutcomes: z.record(z.string(), z.string()).optional(),
});
export type GoldenExpected = z.infer<typeof GoldenExpected>;

/** Reference shares: scenario key (id like "s1" or title) -> outcome code -> share 0..1. */
export const ReferenceStats = z.record(z.string(), z.record(z.string(), z.number().min(0).max(1)));
export type ReferenceStats = z.infer<typeof ReferenceStats>;

export const GoldenStatus = z.enum(["draft", "lawyer_reviewed"]);
export type GoldenStatus = z.infer<typeof GoldenStatus>;

export const GoldenItem = z.object({
  id: z.string(),
  jurisdiction: z.string(),
  domain: z.string(),
  /** Lawyer-style query (`query` in the YAML). */
  question: z.string(),
  expected: GoldenExpected,
  status: GoldenStatus,
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
  mustMention: z.array(z.string()).optional(),
  knownPitfalls: z.array(z.string()).optional(),
  /** Reference shares computed from the corpus; null/absent until the corpus exists. */
  referenceStats: ReferenceStats.nullable().optional(),
  /** Number of provisions/positions/scenarios still flagged `need_check`. */
  needCheck: z.number().int().nonnegative().optional(),
  sourceFile: z.string().optional(),
});
export type GoldenItem = z.infer<typeof GoldenItem>;

/** Metric values; `null` = not measured (see the `skipped` reasons), never NaN. */
export interface EvalMetrics {
  /** Share of golden relevant cases found in the top-k. */
  recallAtK: number | null;
  /** Share of cases whose predicted outcome equals the golden outcome (goal >= 0.95). */
  outcomeAccuracy: number | null;
  /** Share of quotes that are verbatim `text.slice(offset, offset + len)` (goal 1). */
  quoteAccuracy: number | null;
  /** Mean absolute deviation of shares from reference_stats, 0..1 (lower is better). */
  shareDeviation: number | null;
  /** Share of golden scenarios present in the report (goal >= 0.9). */
  scenarioCompleteness: number | null;
  /** Claims without a source; per item a count, summed over items in aggregates (goal 0). */
  unsourcedClaims: number | null;
  /** 1 if the limitations section is present and consistent, else 0. */
  limitationsCorrect: number | null;
}

export type MetricName = keyof EvalMetrics;

export const METRIC_NAMES: readonly MetricName[] = [
  "recallAtK",
  "outcomeAccuracy",
  "quoteAccuracy",
  "shareDeviation",
  "scenarioCompleteness",
  "unsourcedClaims",
  "limitationsCorrect",
];

export type StageName = "retrieval" | "extraction" | "analytics" | "synthesis";

// ---------------------------------------------------------------------------
// Pipeline stages, implemented over src/core in eval/stages.ts. A stage that is absent
// or throws NotImplementedError is "skipped".
// ---------------------------------------------------------------------------

/** Retrieval: ranked case ids for the golden question (best first). */
export interface RetrievalStage {
  retrieve(item: GoldenItem, k: number): Promise<string[]>;
}

/** Extraction: predicted outcome code per case id (called with the golden-labelled case ids). */
export interface ExtractionStage {
  labelOutcomes(item: GoldenItem, caseIds: string[]): Promise<Record<string, string>>;
}

/** Analytics: computed shares per scenario key -> outcome code -> share. */
export interface AnalyticsStage {
  shares(item: GoldenItem): Promise<ReferenceStats>;
}

export interface SynthesisResult {
  report: Report;
  /** Source text of a decision, used to verify quotes by string comparison. */
  decisionText(caseId: string): string | undefined | Promise<string | undefined>;
}

/** Synthesis + verify: the full report for the golden question. */
export interface SynthesisStage {
  synthesize(item: GoldenItem): Promise<SynthesisResult>;
}

export interface EvalStages {
  retrieval?: RetrievalStage;
  extraction?: ExtractionStage;
  analytics?: AnalyticsStage;
  synthesis?: SynthesisStage;
}

export interface StageStatus {
  stage: StageName;
  /** "failed": it threw on every question it was run for. */
  status: "ran" | "partial" | "skipped" | "failed";
  /** Why the stage did not run on every question. */
  reason?: string;
}

export interface EvalItemResult {
  id: string;
  status: GoldenStatus;
  metrics: Partial<EvalMetrics>;
  /** Metric -> why it is null. */
  skipped?: Partial<Record<MetricName, string>>;
  notes?: string[];
}

export type StatusAggregate = EvalMetrics & {
  items: number;
  /** Metric -> number of questions the value is based on. */
  measured: Partial<Record<MetricName, number>>;
  /** Metric -> reason it is null for the whole group. */
  skipped?: Partial<Record<MetricName, string>>;
};

export interface EvalReport {
  startedAt: string;
  /** Metrics are reported separately per golden status. */
  byStatus: Partial<Record<GoldenStatus, StatusAggregate>>;
  items: EvalItemResult[];
  stages?: StageStatus[];
  golden?: { questions: number; byStatus: Partial<Record<GoldenStatus, number>>; needCheck: number };
  k?: number;
}
