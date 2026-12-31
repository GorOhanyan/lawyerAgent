import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { schema } from "@/core/db";

/** Works with node-postgres (prod) and PGlite (tests). */
export type RetrievalDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface Embedder {
  readonly model: string;
  readonly dim: number;
  embed(texts: string[], kind: "query" | "document"): Promise<number[][]>;
}

export interface Reranker {
  rerank(query: string, docs: { id: string; text: string }[], topK?: number): Promise<{ id: string; score: number }[]>;
}

/** Text fragment of a decision; offsets index into `decisions.text`. */
export interface Snippet {
  text: string;
  startOffset: number;
  endOffset: number;
}

export interface Candidate {
  decisionId: string;
  chunkId?: string;
  score: number;
  /** Which query variant / channel found it ("fts", "vector", "provision:<id>"). */
  via: string[];
  /** Best matching chunk (optional extension; absent for provision hits). */
  snippet?: Snippet;
}

export interface RelevantCase extends Candidate {
  /** P(relevant) from the decision model. */
  p: number;
}

export interface SaturationStats {
  rounds: number;
  /** Unique decisions that went through the relevance filter (candidates beyond its per-round limit are not counted). */
  checked: number;
  relevant: number;
  /** Share of new relevant cases in the last round. */
  lastRoundGain: number;
  /** Every query variant that was actually searched (in order). */
  queries?: string[];
  /** Gain per round. */
  roundGains?: number[];
  /** Candidates judged by the relevance filter (default filter only). */
  judged?: number;
  /** Judgements that failed and were kept at the threshold: the relevance filter did not check them. */
  judgeFallbacks?: number;
  stoppedBy?: "saturated" | "exhausted" | "max_rounds";
}

/** Source filter is retrieval-specific (QueryFilters has no source field). */
export interface SearchOptions {
  limit?: number;
  /** Restrict to practice sources by `sources.code`. */
  sources?: string[];
  /** Restrict to proceeding types (decisions.metadata.proceeding; unmarked rows count as "civil"). */
  proceedings?: string[];
}
