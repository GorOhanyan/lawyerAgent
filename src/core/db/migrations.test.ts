/**
 * Applies drizzle/ migrations to an in-process Postgres (PGlite + pgvector)
 * and smoke-tests generated tsvector columns and vector columns.
 */
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMBEDDING_DIM } from "./columns";
import * as schema from "./schema";

describe("drizzle migrations", () => {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client, { schema });

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "drizzle" });
  });
  afterAll(async () => {
    await client.close();
  });

  it("creates all tables", async () => {
    const res = await db.execute<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public' order by 1`,
    );
    const names = res.rows.map((r) => r.table_name);
    for (const t of [
      "jurisdictions", "domains", "sources", "acts", "provisions", "decisions", "chunks",
      "case_cards", "card_factors", "card_provisions", "review_queue", "queries", "reports",
      "golden_items", "llm_calls",
    ]) {
      expect(names).toContain(t);
    }
  });

  it("generates tsvector from the row's fts_config and stores embeddings", async () => {
    await db.insert(schema.jurisdictions).values({
      code: "xx", name: "Test", language: "en", ftsConfig: "english", manifest: {},
    });
    await db.insert(schema.domains).values({
      slug: "test/area", area: "test", name: "Test", taxonomy: {}, outcomes: {},
    });
    const [d] = await db
      .insert(schema.decisions)
      .values({
        jurisdiction: "xx", domain: "test/area", court: "Court", instance: "first",
        decisionDate: "2020-01-01", caseNumber: "1/2020", text: "The boundaries were disputed",
        contentHash: "h1", ftsConfig: "english",
      })
      .returning();
    const match = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from decisions where tsv @@ to_tsquery('english', 'boundary & dispute')`,
    );
    expect(match.rows[0]?.n).toBe(1);

    await db.insert(schema.chunks).values({
      decisionId: d!.id, jurisdiction: "xx", domain: "test/area", ord: 0, startOffset: 0,
      endOffset: 10, text: "boundaries", ftsConfig: "english",
      embedding: Array.from({ length: EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0)),
    });
    const probe = `[${Array.from({ length: EMBEDDING_DIM }, () => 0.1).join(",")}]`;
    const near = await db.execute<{ text: string }>(
      sql`select text from chunks order by embedding <=> ${probe}::vector limit 1`,
    );
    expect(near.rows[0]?.text).toBe("boundaries");
  });
});
