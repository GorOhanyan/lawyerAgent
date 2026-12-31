import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { getDb, rowsOf, schema } from "@/core/db";
import type { QueryFilters } from "@/core/types";
import { embedQuery, embedQueryOrNull, tryGetReranker, vectorLiteral } from "./embedder";
import { anyWordCte, fuseRrf } from "./hybrid";
import type { Candidate, Embedder, Reranker, RetrievalDb, SearchOptions, Snippet } from "./types";

export interface SearchDeps {
  db?: RetrievalDb;
  embedder?: Embedder;
  /** Explicit reranker; `null` disables; undefined = from env if configured. */
  reranker?: Reranker | null;
}

const DEFAULT_LIMIT = 50;
const SNIPPET_CHARS = 400;

/** Optional decision-level filters; `d` = decisions alias. */
function decisionFilters(f: QueryFilters, opts: SearchOptions): SQL[] {
  const c: SQL[] = [];
  if (f.period?.from) c.push(sql`d.decision_date >= ${f.period.from}::date`);
  if (f.period?.to) c.push(sql`d.decision_date <= ${f.period.to}::date`);
  if (f.instances?.length) c.push(sql`d.instance::text in (${sql.join(f.instances.map((i) => sql`${i}`), sql`, `)})`);
  if (f.regions?.length) c.push(sql`d.region in (${sql.join(f.regions.map((r) => sql`${r}`), sql`, `)})`);
  if (opts.sources?.length) {
    c.push(
      sql`d.source_id in (select id from sources where jurisdiction = ${f.jurisdiction} and code in (${sql.join(
        opts.sources.map((s) => sql`${s}`),
        sql`, `,
      )}))`,
    );
  }
  if (opts.proceedings?.length) {
    c.push(
      sql`coalesce(d.metadata->>'proceeding', 'civil') in (${sql.join(
        opts.proceedings.map((p) => sql`${p}`),
        sql`, `,
      )})`,
    );
  }
  return c;
}

interface ChunkHit {
  chunkId: string;
  decisionId: string;
  start: number;
  end: number;
  text: string;
  /** Cosine distance to the query (vector channel only). */
  dist?: number;
}

interface FusedHit {
  hit: ChunkHit;
  score: number;
  via: string[];
  /** Cosine distance of the chunk to the query (null if it was not found by the vector channel). */
  dist: number | null;
}

const HIT_COLUMNS = sql`c.id as "chunkId", c.decision_id as "decisionId", c.start_offset as "start", c.end_offset as "end", c.text`;

/** Chunk-level FTS + pgvector retrieval fused by reciprocal rank fusion; sorted by fused score. */
async function fusedChunks(
  query: string,
  queryVector: Promise<number[] | null>,
  filters: QueryFilters,
  opts: SearchOptions,
  db: RetrievalDb,
  pool: number,
): Promise<FusedHit[]> {
  // Both channels read the chunks of the domain one after another, as they lie on disk, and look decisions up by id.
  // `offset 0` is a planner fence: it keeps the search condition out of the subquery. Left to itself the planner, which
  // badly underestimates the decision filters, may probe the GIN index once per decision: minutes instead of a second.
  const extra = decisionFilters(filters, opts);
  const scope = sql`(
    select * from chunks c
    where c.jurisdiction = ${filters.jurisdiction} and c.domain = ${filters.domain}
      ${extra.length ? sql`and (select ${sql.join(extra, sql` and `)} from decisions d where d.id = c.decision_id)` : sql``}
    offset 0
  ) c`;

  const byWords = async (): Promise<ChunkHit[]> => {
    const res = await db.execute(sql`${anyWordCte(query, filters.jurisdiction)}
      select ${HIT_COLUMNS} from ${scope}, q
      where c.tsv @@ q.any_word
      order by ts_rank_cd(c.tsv, q.any_word) desc, c.id
      limit ${pool}`);
    return rowsOf<ChunkHit>(res);
  };

  // Exact search on purpose: the HNSW index is much faster, but with the domain filter it loses up to a fifth of the
  // nearest chunks, some of them from the top, when the question is far from the bulk of the texts.
  const byMeaning = async (): Promise<ChunkHit[]> => {
    const vector = await queryVector;
    if (!vector) return [];
    const res = await db.execute(sql`
      select ${HIT_COLUMNS}, c.embedding <=> ${vectorLiteral(vector)} as dist from ${scope}
      where c.embedding is not null
      order by dist, c.id
      limit ${pool}`);
    return rowsOf<ChunkHit>(res);
  };

  const [fts, vec] = await Promise.all([byWords(), byMeaning()]);
  const inFts = new Map(fts.map((h) => [h.chunkId, h]));
  const inVec = new Map(vec.map((h) => [h.chunkId, h]));
  return fuseRrf([[...inFts.keys()], [...inVec.keys()]]).map(({ id, score }) => ({
    hit: (inFts.get(id) ?? inVec.get(id))!,
    score,
    via: [...(inFts.has(id) ? ["fts"] : []), ...(inVec.has(id) ? ["vector"] : [])],
    dist: inVec.get(id)?.dist ?? null,
  }));
}

/**
 * Hybrid search over chunks: BM25-style FTS (OR of stemmed terms) fused with pgvector
 * cosine search by reciprocal rank fusion; best chunk per decision; optional rerank.
 */
export async function hybridSearch(
  query: string,
  filters: QueryFilters,
  opts: SearchOptions = {},
  deps: SearchDeps = {},
): Promise<Candidate[]> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const pool = limit * 4; // chunk-level pool: several chunks may belong to one decision
  const db = deps.db ?? (getDb() as unknown as RetrievalDb);
  const fused = await fusedChunks(query, embedQuery(query, deps.embedder), filters, opts, db, pool);

  // Best chunk per decision.
  const perDecision = new Map<string, { hit: ChunkHit; score: number; via: Set<string> }>();
  for (const e of fused) {
    const cur = perDecision.get(e.hit.decisionId);
    if (!cur) perDecision.set(e.hit.decisionId, { hit: e.hit, score: e.score, via: new Set(e.via) });
    else {
      cur.score += e.score * 0.1; // small bonus for several matching chunks
      e.via.forEach((v) => cur.via.add(v));
    }
  }
  let out: Candidate[] = [...perDecision.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((e) => ({
      decisionId: e.hit.decisionId,
      chunkId: e.hit.chunkId,
      score: e.score,
      via: [...e.via],
      snippet: snippetOf(e.hit),
    }));

  const reranker = deps.reranker === undefined ? tryGetReranker() : deps.reranker;
  if (reranker && out.length > 1) {
    const byId = new Map(out.map((c) => [c.decisionId, c]));
    const ranked = await reranker.rerank(
      query,
      out.map((c) => ({ id: c.decisionId, text: c.snippet!.text })),
      limit,
    );
    out = ranked.flatMap((r) => {
      const c = byId.get(r.id);
      return c ? [{ ...c, score: r.score, via: [...c.via, "rerank"] }] : [];
    });
  }
  return out;
}

export interface Passage {
  decisionId: string;
  chunkId: string;
  /** Offsets index into decisions.text. */
  startOffset: number;
  endOffset: number;
  text: string;
  score: number;
  via: string[];
  dist: number | null;
}

export interface PassageGroup {
  decisionId: string;
  score: number;
  /** Best passages of the decision, best first. */
  passages: Passage[];
}

export interface PassageDeps {
  db?: RetrievalDb;
  embedder?: Embedder;
  /** Vector of the query if the caller already has it (null = search by words only); computed here otherwise. */
  queryVector?: Promise<number[] | null>;
}

/**
 * Top decisions with their best 1..perDecision chunks each (for the quick chat: the model reads the passages).
 * Decisions are ranked by their best chunk plus a small bonus for further matching chunks.
 */
export async function searchPassages(
  query: string,
  filters: QueryFilters,
  opts: SearchOptions & { perDecision?: number } = {},
  deps: PassageDeps = {},
): Promise<PassageGroup[]> {
  const limit = opts.limit ?? 12;
  const per = opts.perDecision ?? 3;
  const db = deps.db ?? (getDb() as unknown as RetrievalDb);
  const queryVector = deps.queryVector ?? embedQueryOrNull(query, deps.embedder);
  const fused = await fusedChunks(query, queryVector, filters, opts, db, Math.max(limit * 8, 80));
  const groups = new Map<string, PassageGroup>();
  for (const e of fused) {
    const p: Passage = {
      decisionId: e.hit.decisionId,
      chunkId: e.hit.chunkId,
      startOffset: e.hit.start,
      endOffset: e.hit.end,
      text: e.hit.text,
      score: e.score,
      via: e.via,
      dist: e.dist,
    };
    const g = groups.get(p.decisionId);
    if (!g) groups.set(p.decisionId, { decisionId: p.decisionId, score: p.score, passages: [p] });
    else if (g.passages.length < per) {
      g.passages.push(p);
      g.score += p.score * 0.3;
    }
  }
  return [...groups.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

const snippetOf = (h: ChunkHit): Snippet => ({
  text: h.text.length > SNIPPET_CHARS * 3 ? h.text.slice(0, SNIPPET_CHARS * 3) : h.text,
  startOffset: h.start,
  endOffset: h.start + Math.min(h.text.length, SNIPPET_CHARS * 3),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/**
 * All decisions where the given provisions were applied (card_provisions -> case_cards -> decisions).
 * Entries that look like UUIDs match `provision_id`; anything else is matched against the written
 * reference (`raw_ref ILIKE %ref%`).
 */
export async function searchByProvisions(
  provisionIds: string[],
  filters: QueryFilters,
  opts: SearchOptions = {},
  deps: Pick<SearchDeps, "db"> = {},
): Promise<Candidate[]> {
  if (provisionIds.length === 0) return [];
  const db = deps.db ?? (getDb() as unknown as RetrievalDb);
  const ids = provisionIds.filter((x) => UUID.test(x));
  const refs = provisionIds.filter((x) => !UUID.test(x) && x.trim());
  const match: SQL[] = [];
  if (ids.length) match.push(inArray(schema.cardProvisions.provisionId, ids));
  for (const r of refs) match.push(sql`${schema.cardProvisions.rawRef} ilike ${`%${escapeLike(r.trim())}%`}`);
  if (match.length === 0) return [];

  const d = schema.decisions;
  const conds: SQL[] = [
    eq(schema.cardProvisions.jurisdiction, filters.jurisdiction),
    eq(schema.caseCards.jurisdiction, filters.jurisdiction),
    eq(schema.caseCards.domain, filters.domain),
    eq(d.jurisdiction, filters.jurisdiction),
    eq(d.domain, filters.domain),
    or(...match)!,
  ];
  if (filters.period?.from) conds.push(sql`${d.decisionDate} >= ${filters.period.from}::date`);
  if (filters.period?.to) conds.push(sql`${d.decisionDate} <= ${filters.period.to}::date`);
  if (filters.instances?.length) conds.push(inArray(d.instance, filters.instances));
  if (filters.regions?.length) conds.push(inArray(d.region, filters.regions));
  if (opts.sources?.length) {
    conds.push(
      inArray(
        d.sourceId,
        db
          .select({ id: schema.sources.id })
          .from(schema.sources)
          .where(and(eq(schema.sources.jurisdiction, filters.jurisdiction), inArray(schema.sources.code, opts.sources))),
      ),
    );
  }
  const rows = await db
    .select({
      decisionId: d.id,
      provisionId: schema.cardProvisions.provisionId,
      rawRef: schema.cardProvisions.rawRef,
      start: schema.cardProvisions.startOffset,
      end: schema.cardProvisions.endOffset,
      quote: schema.cardProvisions.quote,
    })
    .from(schema.cardProvisions)
    .innerJoin(schema.caseCards, eq(schema.caseCards.id, schema.cardProvisions.cardId))
    .innerJoin(d, eq(d.id, schema.caseCards.decisionId))
    .where(and(...conds))
    .orderBy(d.id)
    .limit(opts.limit ?? 5000);

  const by = new Map<string, Candidate>();
  for (const r of rows) {
    const via = `provision:${r.provisionId ?? r.rawRef}`;
    const c = by.get(r.decisionId) ?? { decisionId: r.decisionId, score: 0, via: [] };
    if (!c.via.includes(via)) {
      c.via.push(via);
      c.score = c.via.length; // more matched provisions = stronger
    }
    if (!c.snippet && r.quote && r.start != null && r.end != null) {
      c.snippet = { text: r.quote, startOffset: r.start, endOffset: r.end };
    }
    by.set(r.decisionId, c);
  }
  return [...by.values()].sort((a, b) => b.score - a.score);
}
