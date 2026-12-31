/**
 * Hybrid retrieval: FTS (text search configuration of the jurisdiction) + pgvector, rerank,
 * search-until-saturation, search by provision, relevance filter via the decision model.
 */
export * from "./types";
export {
  HttpEmbedder,
  HttpReranker,
  getEmbedder,
  getReranker,
  tryGetEmbedder,
  tryGetReranker,
  embedQuery,
  embedQueryOrNull,
  embedChunks,
  type EmbedChunksOptions,
} from "./embedder";
export { MAX_QUERY_CHARS } from "./hybrid";
export { hybridSearch, searchByProvisions, searchPassages, type SearchDeps, type Passage, type PassageDeps, type PassageGroup } from "./search";
export { searchLegislation, listActTitles, type LegislationHit, type LegislationSearchDeps, type LegislationSearchOptions } from "./legislation";
export {
  filterRelevant,
  llmJudge,
  relevanceThreshold,
  saturationMinGain,
  type JudgeStats,
  type RelevanceJudge,
  type RelevanceDeps,
} from "./relevance";
export { expandQuery, searchUntilSaturation, rankedCaseIds, type QueryExpander, type SaturationDeps } from "./saturation";
