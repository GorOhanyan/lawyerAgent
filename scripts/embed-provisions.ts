/**
 * Embeds whole articles in force (valid_to is null, path art:N) that have no embedding yet. Idempotent and resumable.
 *
 *   pnpm provisions:embed [--dry] [--limit N] [--batch 64]
 *
 * --dry prints the count, chars, estimated tokens and cost, and exits (no API calls).
 */
import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { closeDb, getDb, rowsOf, type Db } from "@/core/db";
import { analyzeTables } from "@/core/db/analyze";
import { loadEnv } from "@/core/env";
import { getEmbedder, writeEmbeddings } from "@/core/retrieval/embedder";
import type { Embedder } from "@/core/retrieval/types";

const MAX_CHARS = 6000;
const CHARS_PER_TOKEN = 3;
const BUDGET_USD = 0.15;
const WHERE = sql`valid_to is null and path ~ '^art:[^/]+$' and embedding is null`;

export async function main(argv: string[], deps: { db?: Pick<Db, "execute">; embedder?: Embedder } = {}): Promise<void> {
  loadEnv();
  const pricePerMTokens = Number(process.env.EMBEDDINGS_PRICE_PER_M ?? 0.02);
  const { values } = parseArgs({
    args: argv,
    options: { dry: { type: "boolean" }, limit: { type: "string" }, batch: { type: "string" } },
  });
  const limit = values.limit ? Number(values.limit) : undefined;
  const batchSize = Math.max(1, Number(values.batch ?? 64));
  const db = deps.db ?? getDb();

  const [stat] = rowsOf<{ n: string; chars: string }>(
    await db.execute(sql`select count(*) as n, coalesce(sum(least(length(label || ' ' || coalesce(heading, '') || ' ' || text), ${MAX_CHARS})), 0) as chars from provisions where ${WHERE}`),
  );
  const total = Math.min(Number(stat!.n), limit ?? Infinity);
  const chars = Number(stat!.chars);
  const estTokens = Math.round(chars / CHARS_PER_TOKEN);
  const estCost = (estTokens / 1e6) * pricePerMTokens;
  console.log(`to embed: ${stat!.n} provisions, ${chars} chars (capped at ${MAX_CHARS}), ~${estTokens} tokens, ~$${estCost.toFixed(4)} (budget $${BUDGET_USD})`);
  if (values.dry) return;
  if (estCost > BUDGET_USD && !limit) throw new Error("estimate exceeds the budget; use --limit");

  const embedder = deps.embedder ?? getEmbedder();
  let done = 0;
  let usedTokens = 0;
  const started = Date.now();
  while (done < total) {
    const take = Math.min(batchSize, total - done);
    const rows = rowsOf<{ id: string; label: string; heading: string | null; text: string }>(
      await db.execute(sql`select id, label, heading, text from provisions where ${WHERE} order by id limit ${take}`),
    );
    if (rows.length === 0) break;
    const inputs = rows.map((r) => [r.label, r.heading, r.text].filter(Boolean).join(" ").slice(0, MAX_CHARS));
    const vecs = await embedder.embed(inputs, "document");
    if (vecs.length !== rows.length) throw new Error("Embedder returned a different number of vectors");
    await writeEmbeddings(db, "provisions", rows.map((r, i) => ({ id: r.id, embedding: vecs[i]! })));
    done += rows.length;
    usedTokens += inputs.reduce((s, t) => s + Math.ceil(t.length / CHARS_PER_TOKEN), 0);
    const sec = (Date.now() - started) / 1000;
    console.log(`${done}/${total} (${sec.toFixed(0)}s, ~$${((usedTokens / 1e6) * pricePerMTokens).toFixed(4)} est.)`);
  }
  if (done) await analyzeTables(db, ["provisions"]);
  console.log(`done: ${done} embedded in ${((Date.now() - started) / 1000).toFixed(0)}s`);
}

if (process.argv[1]?.endsWith("embed-provisions.ts")) {
  main(process.argv.slice(2))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}
