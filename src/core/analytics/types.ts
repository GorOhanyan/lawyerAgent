import type { LlmClient } from "@/core/llm";
import type { ExtractDb } from "@/core/extract";
import type { PluginRegistry } from "@/plugins/registry";

export interface ScenarioDraft {
  title: string;
  description: string;
  /** Norm / plenum / review the scenario comes from. */
  basis?: string;
  provisionIds?: string[];
  /** "theory": from norms and plenum rulings; "practice": found in the cards themselves. */
  origin?: "theory" | "practice";
}

export interface CardForStats {
  cardId: string;
  decisionId: string;
  caseGroupId: string;
  finalOutcome: string | null;
  factors: string[];
  /** Absent = treated as agreed. Only agreed / human_verified cards vote. */
  labelStatus?: string;
}

export interface AnalyticsDeps {
  db?: ExtractDb;
  llm?: LlmClient;
  registry?: PluginRegistry;
}

/** Card as loaded from the database: statistics input plus what is needed for display. */
export interface LoadedCard extends CardForStats {
  summary: string;
  court: string;
  caseNumber: string;
  decisionDate: string;
  url: string | null;
  region: string | null;
  instance: string;
  /** Verbatim factor quotes (offsets index into decisions.text), candidates for examples. */
  quotes: { factor: string; quote: string; start: number; end: number }[];
  /** decisions.text, to re-verify quotes by string comparison. */
  text: string;
}

/** Why cards did not enter the shares (all counted, none silently dropped). */
export interface ExclusionStats {
  disputed: number;
  pending: number;
  rejected: number;
  noOutcome: number;
  /** Cards merged into another card of the same case group (one case = one vote). */
  mergedInstances: number;
  /** Quotes dropped because they were not verbatim. */
  badQuotes: number;
}
