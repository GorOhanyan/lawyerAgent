import { and, eq, isNull, sql } from "drizzle-orm";
import { getDb, schema } from "@/core/db";
import { analyzeTables } from "@/core/db/analyze";
import { EMBEDDING_DIM } from "@/core/db/columns";
import type { Embedder, Reranker, RetrievalDb } from "./types";

type FetchFn = typeof fetch;

export interface ProviderEnv {
  provider: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  /** Timeout of one attempt to embed a search query. */
  queryTimeoutMs?: number;
}

const BATCH = 96;

interface CallPolicy {
  /** Per attempt. */
  timeoutMs: number;
  attempts: number;
}
/** A person waits for a query, so it gives up quickly; bulk work can afford to be patient. */
const QUERY_POLICY: CallPolicy = { timeoutMs: 8_000, attempts: 2 };
const BULK_POLICY: CallPolicy = { timeoutMs: 60_000, attempts: 4 };
const RETRY_DELAY_MS = 500;

/** The provider refused the request itself: repeating it will not help. */
class RejectedError extends Error {}

/** POST with a timeout per attempt; network errors, timeouts, 429 and 5xx are retried with a growing pause. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function postJson(fetchFn: FetchFn, url: string, apiKey: string, body: unknown, policy: CallPolicy): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(policy.timeoutMs),
      });
      if (res.ok) return await res.json();
      const message = `${url} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      throw res.status === 429 || res.status >= 500 ? new Error(message) : new RejectedError(message);
    } catch (err) {
      if (err instanceof RejectedError || attempt >= policy.attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * 2 ** (attempt - 1)));
    }
  }
}

/** Embedder for voyage | cohere | openrouter (OpenAI-compatible /embeddings). */
export class HttpEmbedder implements Embedder {
  readonly model: string;
  readonly dim: number;
  constructor(
    private readonly cfg: ProviderEnv,
    dim = EMBEDDING_DIM,
    private readonly fetchFn: FetchFn = fetch,
  ) {
    this.model = cfg.model;
    this.dim = dim;
  }

  async embed(texts: string[], kind: "query" | "document"): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) out.push(...(await this.batch(texts.slice(i, i + BATCH), kind)));
    for (const v of out) {
      if (v.length !== this.dim) throw new Error(`Embedding dim ${v.length} != EMBEDDING_DIM ${this.dim} (model ${this.model})`);
    }
    return out;
  }

  private async batch(texts: string[], kind: "query" | "document"): Promise<number[][]> {
    const { provider, model, apiKey, baseUrl, queryTimeoutMs = QUERY_POLICY.timeoutMs } = this.cfg;
    const policy = kind === "query" ? { ...QUERY_POLICY, timeoutMs: queryTimeoutMs } : BULK_POLICY;
    if (provider === "voyage") {
      const r = await postJson(this.fetchFn, `${baseUrl ?? "https://api.voyageai.com/v1"}/embeddings`, apiKey, {
        model,
        input: texts,
        input_type: kind,
        output_dimension: this.dim,
      }, policy);
      return (r.data as { embedding: number[]; index: number }[]).sort((a, b) => a.index - b.index).map((d) => d.embedding);
    }
    if (provider === "cohere") {
      const r = await postJson(this.fetchFn, `${baseUrl ?? "https://api.cohere.com/v2"}/embed`, apiKey, {
        model,
        texts,
        input_type: kind === "query" ? "search_query" : "search_document",
        embedding_types: ["float"],
      }, policy);
      return r.embeddings.float as number[][];
    }
    if (provider === "openrouter" || provider === "openai") {
      const r = await postJson(this.fetchFn, `${baseUrl ?? "https://openrouter.ai/api/v1"}/embeddings`, apiKey, {
        model,
        input: texts,
        dimensions: this.dim,
      }, policy);
      return (r.data as { embedding: number[]; index: number }[]).sort((a, b) => a.index - b.index).map((d) => d.embedding);
    }
    throw new Error(`Unknown EMBEDDINGS_PROVIDER "${provider}" (voyage | cohere | openrouter)`);
  }
}

/** Reranker for cohere | voyage. */
export class HttpReranker implements Reranker {
  constructor(
    private readonly cfg: ProviderEnv,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  async rerank(query: string, docs: { id: string; text: string }[], topK?: number): Promise<{ id: string; score: number }[]> {
    if (docs.length === 0) return [];
    const { provider, model, apiKey, baseUrl } = this.cfg;
    const documents = docs.map((d) => d.text);
    let rows: { index: number; relevance_score: number }[];
    if (provider === "cohere") {
      const r = await postJson(this.fetchFn, `${baseUrl ?? "https://api.cohere.com/v2"}/rerank`, apiKey, {
        model,
        query,
        documents,
        top_n: topK ?? docs.length,
      }, BULK_POLICY);
      rows = r.results;
    } else if (provider === "voyage") {
      const r = await postJson(this.fetchFn, `${baseUrl ?? "https://api.voyageai.com/v1"}/rerank`, apiKey, {
        model,
        query,
        documents,
        top_k: topK ?? docs.length,
      }, BULK_POLICY);
      rows = r.data;
    } else {
      throw new Error(`Unknown RERANK_PROVIDER "${provider}" (cohere | voyage)`);
    }
    return rows
      .map((x) => ({ id: docs[x.index]!.id, score: x.relevance_score }))
      .sort((a, b) => b.score - a.score);
  }
}

function envCfg(prefix: "EMBEDDINGS" | "RERANK", env: Record<string, string | undefined>): ProviderEnv | undefined {
  const provider = env[`${prefix}_PROVIDER`]?.trim();
  const model = env[`${prefix}_MODEL`]?.trim();
  const apiKey = env[`${prefix}_API_KEY`]?.trim();
  if (!provider || !model) return undefined;
  if (!apiKey) throw new Error(`${prefix}_API_KEY is not set`);
  return {
    provider,
    model,
    apiKey,
    baseUrl: env[`${prefix}_BASE_URL`]?.trim() || undefined,
    queryTimeoutMs: Number(env.EMBEDDINGS_TIMEOUT_MS) || undefined,
  };
}

/** Provider configured by EMBEDDINGS_PROVIDER / EMBEDDINGS_MODEL / EMBEDDINGS_API_KEY [/ EMBEDDINGS_BASE_URL]. */
export function getEmbedder(env: Record<string, string | undefined> = process.env): Embedder {
  const cfg = envCfg("EMBEDDINGS", env);
  if (!cfg) throw new Error("EMBEDDINGS_PROVIDER / EMBEDDINGS_MODEL are not set (see .env.example)");
  const dim = Number(env.EMBEDDING_DIM ?? EMBEDDING_DIM);
  if (dim !== EMBEDDING_DIM) throw new Error(`EMBEDDING_DIM=${dim} does not match the DB column (${EMBEDDING_DIM})`);
  return new HttpEmbedder(cfg, dim);
}

export function getReranker(env: Record<string, string | undefined> = process.env): Reranker {
  const cfg = envCfg("RERANK", env);
  if (!cfg) throw new Error("RERANK_PROVIDER / RERANK_MODEL are not set (see .env.example)");
  return new HttpReranker(cfg);
}

/** Reranker if configured, otherwise undefined (rerank is optional). */
export function tryGetReranker(env: Record<string, string | undefined> = process.env): Reranker | undefined {
  return envCfg("RERANK", env) ? getReranker(env) : undefined;
}

/** Embedder if configured, otherwise undefined (search then works by words only). */
export function tryGetEmbedder(env: Record<string, string | undefined> = process.env): Embedder | undefined {
  return envCfg("EMBEDDINGS", env) ? getEmbedder(env) : undefined;
}

/** Vector of a search query, or null when no embedder is configured. */
export async function embedQuery(query: string, embedder = tryGetEmbedder()): Promise<number[] | null> {
  return (await embedder?.embed([query], "query"))?.[0] ?? null;
}

/** embedQuery for callers that can go on without vectors: a provider failure is logged and gives null. */
export async function embedQueryOrNull(query: string, embedder?: Embedder): Promise<number[] | null> {
  try {
    return await embedQuery(query, embedder);
  } catch (err) {
    console.warn(`query embedding failed, searching by words only: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export const vectorLiteral = (v: number[]) => sql`${JSON.stringify(v)}::vector`;

/** Rows per update: the caller may choose any batch size, but a statement has at most 65535 bind parameters. */
const WRITE_BATCH = 500;

/** Stores vectors for the rows that still have none. */
export async function writeEmbeddings(
  db: Pick<RetrievalDb, "execute">,
  table: "chunks" | "provisions",
  rows: { id: string; embedding: number[] }[],
): Promise<void> {
  const target = sql.identifier(table);
  for (let i = 0; i < rows.length; i += WRITE_BATCH) {
    const values = rows.slice(i, i + WRITE_BATCH).map((r) => sql`(${r.id}::uuid, ${vectorLiteral(r.embedding)})`);
    await db.execute(sql`update ${target} set embedding = v.embedding from (values ${sql.join(values, sql`, `)}) as v(id, embedding)
      where ${target}.id = v.id and ${target}.embedding is null`);
  }
}

export interface EmbedChunksOptions {
  jurisdiction?: string;
  domain?: string;
  /** Stop after this many chunks (default: all). */
  limit?: number;
  batchSize?: number;
}

/**
 * Backfill: embeds only chunks with `embedding IS NULL`, so it is idempotent and resumable.
 * Returns the number of chunks written.
 */
export async function embedChunks(
  opts: EmbedChunksOptions = {},
  deps: { db?: RetrievalDb; embedder?: Embedder } = {},
): Promise<{ embedded: number }> {
  const db = deps.db ?? (getDb() as unknown as RetrievalDb);
  const embedder = deps.embedder ?? getEmbedder();
  const batchSize = Math.max(1, opts.batchSize ?? 64);
  const conds = [isNull(schema.chunks.embedding)];
  if (opts.jurisdiction) conds.push(eq(schema.chunks.jurisdiction, opts.jurisdiction));
  if (opts.domain) conds.push(eq(schema.chunks.domain, opts.domain));
  let embedded = 0;
  while (opts.limit === undefined || embedded < opts.limit) {
    const take = opts.limit === undefined ? batchSize : Math.min(batchSize, opts.limit - embedded);
    const rows = await db
      .select({ id: schema.chunks.id, text: schema.chunks.text })
      .from(schema.chunks)
      .where(and(...conds))
      .orderBy(schema.chunks.id)
      .limit(take);
    if (rows.length === 0) break;
    const vecs = await embedder.embed(rows.map((r) => r.text), "document");
    if (vecs.length !== rows.length) throw new Error("Embedder returned a different number of vectors");
    await writeEmbeddings(db, "chunks", rows.map((r, i) => ({ id: r.id, embedding: vecs[i]! })));
    embedded += rows.length;
    if (rows.length < take) break;
  }
  if (embedded) await analyzeTables(db, ["decisions", "chunks"]); // embedding is the last step of a practice import
  return { embedded };
}
