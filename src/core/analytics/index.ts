/**
 * Analytics core: query parsing, scenario map (council.union), assignment of cards to scenarios,
 * statistics IN CODE (n, shares, Wilson CI, factor frequencies).
 */
export type { AnalyticsDeps, CardForStats, ExclusionStats, LoadedCard, ScenarioDraft } from "./types";
export { parseQuery, baselineFeatures } from "./query";
export { buildScenarioMap, discoverScenarios, mergeScenarios, assignScenarios, MIN_ASSIGN_CONFIDENCE, NONE_OPTION } from "./scenarios";
export { wilsonInterval, outcomeShares, factorStats, groupVotes } from "./stats";
export {
  computeScenarioStats,
  analyzeQuery,
  buildLimitations,
  buildClaims,
  reportShares,
  UNASSIGNED_TITLE,
  type AnalyzeArgs,
  type ScenarioStatsResult,
} from "./compute";
export { loadCards, loadCardsForDecisions, dbOf } from "./cards";
export { pct, pctRange } from "./format";
