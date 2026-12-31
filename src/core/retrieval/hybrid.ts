/** Pieces shared by the hybrid (full-text + vector) searches over decisions and legislation. */
import { sql, type SQL } from "drizzle-orm";

/**
 * Longest text searched by words. Ranking gets slower much faster than the query gets longer: over the largest domain
 * (49 thousand chunks) 100 characters take 2 s, 400 take 6 s, 1000 take 26 s, and PGlite serves nobody else meanwhile.
 */
export const MAX_QUERY_CHARS = 400;

/**
 * CTE `q(any_word)`: a tsquery that matches any stemmed word of the text. The text search configuration is the
 * jurisdiction's, the same one its rows are indexed with, so the query is parsed once and not again for every row.
 */
export const anyWordCte = (text: string, jurisdiction: string): SQL => sql`
  with q as materialized (
    select replace(plainto_tsquery(fts_config, ${text.slice(0, MAX_QUERY_CHARS)})::text, '&', '|')::tsquery as any_word
    from jurisdictions where code = ${jurisdiction}
  )`;

const RRF_K = 60;

/** Reciprocal rank fusion of ranked id lists: score = sum of 1/(k + rank), rank from 1. Best first, stable on ties. */
export function fuseRrf(lists: string[][], k = RRF_K): { id: string; score: number }[] {
  const scores = new Map<string, number>();
  for (const list of lists) list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
  return [...scores].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}
