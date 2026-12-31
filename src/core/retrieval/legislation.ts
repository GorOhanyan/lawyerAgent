import { sql } from "drizzle-orm";
import { getDb, rowsOf } from "@/core/db";
import { embedQueryOrNull, vectorLiteral } from "./embedder";
import { anyWordCte, fuseRrf } from "./hybrid";
import type { Embedder, RetrievalDb } from "./types";

export interface LegislationHit {
  provisionId: string;
  actId: string;
  /** Act short title, e.g. "ГК РФ". */
  act: string;
  /** Reference inside the act, e.g. "ст. 43". */
  label: string;
  heading: string | null;
  text: string;
  score: number;
  /** ref: explicit article; fts / vector: one channel; fts+vector: found by both. */
  via: "fts" | "ref" | "vector" | "fts+vector";
  /** Cosine distance to the query (vector channel only). */
  dist?: number | null;
}

export interface LegislationSearchOptions {
  limit?: number;
  /** Provisions in force on this date (default: today). */
  date?: string;
  /** Explicit articles (e.g. proposed by the planner): act short title + article number. */
  refs?: { act: string; article: string }[];
}

export interface LegislationSearchDeps {
  db?: RetrievalDb;
  embedder?: Embedder;
  /** Vector of the query if the caller already has it (null = search by words only); computed here otherwise. */
  queryVector?: Promise<number[] | null>;
}

const maxVectorDist = () => {
  const v = Number(process.env.LEGISLATION_MAX_VECTOR_DIST);
  return process.env.LEGISLATION_MAX_VECTOR_DIST && Number.isFinite(v) ? v : 0.55;
};

interface ProvisionRow {
  id: string;
  act_id: string;
  path: string;
  short_title: string | null;
  title: string;
  label: string;
  heading: string | null;
  text: string;
  score?: number;
  dist?: number;
}

const toHit = (r: ProvisionRow, via: LegislationHit["via"]): LegislationHit => ({
  provisionId: r.id,
  actId: r.act_id,
  act: r.short_title ?? r.title,
  label: r.label,
  heading: r.heading,
  text: r.text,
  score: Number(r.score ?? 0),
  via,
  ...(r.dist === undefined ? {} : { dist: Number(r.dist) }),
});

/**
 * Articles of the jurisdiction's acts in force on `date`: explicitly requested ones first, then FTS and vector search
 * over whole articles (path `art:N`, no sub-parts). Acts of the given domain and cross-domain acts (domain null) only.
 */
export async function searchLegislation(
  query: string,
  jurisdiction: string,
  domain: string,
  opts: LegislationSearchOptions = {},
  deps: LegislationSearchDeps = {},
): Promise<LegislationHit[]> {
  const db = deps.db ?? (getDb() as unknown as RetrievalDb);
  const queryVector = deps.queryVector ?? embedQueryOrNull(query, deps.embedder);
  const limit = opts.limit ?? 8;
  const pool = Math.max(limit * 3, 20);
  const date = opts.date ?? new Date().toISOString().slice(0, 10);

  const columns = sql`p.id, p.act_id, p.path, p.short_title, p.title, p.label, p.heading, p.text`;
  const inForce = sql`
    select p.*, a.short_title, a.title from provisions p join acts a on a.id = p.act_id
    where p.jurisdiction = ${jurisdiction} and (a.domain is null or a.domain = ${domain})
      and p.valid_from <= ${date}::date and (p.valid_to is null or p.valid_to > ${date}::date)
      and p.path ~ '^art:[^/]+$'`;
  const searchScope = sql`(${inForce} offset 0) p`; // the same planner fence as in fusedChunks (search.ts)

  const byRefs = async (): Promise<LegislationHit[]> => {
    const refs = (opts.refs ?? [])
      .map((r) => ({ act: r.act, number: /\d+(?:(?:\.\d+)+-\d+(?![\d.]*\d)|(?:\.\d+)*)/.exec(r.article)?.[0] })) // "ст. 39.20" -> "39.20", "123.16-1"
      .filter((r) => r.act.trim() && r.number)
      .map((r) => ({ act: r.act, path: `art:${r.number}` }));
    if (refs.length === 0) return [];
    const wanted = refs.map((r) => sql`(p.path = ${r.path} and ${r.act} in (p.short_title, p.title))`);
    const res = await db.execute(sql`
      select ${columns} from (${inForce}) p where ${sql.join(wanted, sql` or `)}`);
    const rows = rowsOf<ProvisionRow>(res);
    // in the order of the request, one edition per article
    return refs.flatMap((ref) => {
      const row = rows.find((r) => r.path === ref.path && (r.short_title === ref.act || r.title === ref.act));
      return row ? [toHit(row, "ref")] : [];
    });
  };

  const byWords = async (): Promise<LegislationHit[]> => {
    const res = await db.execute(sql`${anyWordCte(query, jurisdiction)}
      select ${columns}, ts_rank_cd(p.tsv, q.any_word) as score from ${searchScope}, q
      where p.tsv @@ q.any_word
      order by score desc, p.id
      limit ${pool}`);
    return rowsOf<ProvisionRow>(res).map((r) => toHit(r, "fts"));
  };

  const byMeaning = async (): Promise<LegislationHit[]> => {
    const vector = await queryVector;
    if (!vector) return [];
    const res = await db.execute(sql`
      select ${columns}, p.embedding <=> ${vectorLiteral(vector)} as dist from ${searchScope}
      where p.embedding is not null
      order by dist, p.id
      limit ${pool}`);
    return rowsOf<ProvisionRow>(res).map((r) => toHit(r, "vector"));
  };

  const [refs, fts, nearest] = await Promise.all([byRefs(), byWords(), byMeaning()]);

  const found = new Map(fts.map((h) => [h.provisionId, h]));
  const maxDist = maxVectorDist();
  const vec = nearest.filter((h) => found.has(h.provisionId) || h.dist! <= maxDist);
  for (const h of vec) {
    const byFts = found.get(h.provisionId);
    found.set(h.provisionId, byFts ? { ...byFts, via: "fts+vector", dist: h.dist } : h);
  }
  const out = new Map(refs.map((h) => [h.provisionId, h]));
  for (const { id, score } of fuseRrf([fts, vec].map((hits) => hits.map((h) => h.provisionId)))) {
    if (!out.has(id)) out.set(id, { ...found.get(id)!, score });
  }
  return [...out.values()].slice(0, Math.max(limit, opts.refs?.length ?? 0));
}

const ACT_TITLES_TTL_MS = 10 * 60_000;
type TitlesCache = Map<string, { titles: string[]; expires: number }>;
const titlesByDb = new WeakMap<RetrievalDb, TitlesCache>();

/** Names of acts that have provisions in force (for the planner prompt). Cached: the list changes only on import. */
export async function listActTitles(jurisdiction: string, deps: { db?: RetrievalDb } = {}): Promise<string[]> {
  const db = deps.db ?? (getDb() as unknown as RetrievalDb);
  const cache: TitlesCache = titlesByDb.get(db) ?? new Map();
  titlesByDb.set(db, cache);
  const cached = cache.get(jurisdiction);
  if (cached && cached.expires > Date.now()) return cached.titles;

  const res = await db.execute(sql`
    select distinct coalesce(a.short_title, a.title) as t from acts a
    where a.jurisdiction = ${jurisdiction} and exists (select 1 from provisions p where p.act_id = a.id and p.valid_to is null)
    order by 1`);
  const titles = rowsOf<{ t: string }>(res).map((r) => r.t);
  if (titles.length) cache.set(jurisdiction, { titles, expires: Date.now() + ACT_TITLES_TTL_MS });
  return titles;
}
