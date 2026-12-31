/** `pnpm ingest:sample` loads the synthetic corpus without LLM/network, and re-running is a no-op. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import { rowsOf, schema } from "@/core/db";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { getRegistry } from "@/plugins/registry";
import { runIngestCli } from "../../scripts/ingest";

const registry = getRegistry();
let db: AnyDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

type Out = {
  decisions: number;
  practice: Record<string, { fetched: number; inserted: number; duplicates: number; errors: unknown[] }>;
  legislation: { acts: number; revisions: number; errors: unknown[] };
};

describe("pnpm ingest:sample", () => {
  it("imports 50 decisions in 3 domains and one act in 2 editions; groups instances conservatively", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const out = (await runIngestCli(["--sample"], { db, registry, log: () => {} })) as unknown as Out;
    expect(fetchSpy).not.toHaveBeenCalled(); // no network (and no LLM: no client was even given)
    fetchSpy.mockRestore();

    expect(out.decisions).toBe(50);
    expect(Object.fromEntries(Object.entries(out.practice).map(([d, s]) => [d, s.inserted]))).toEqual({
      "civil/land": 20,
      "civil/housing": 15,
      "civil/consumer": 15,
    });
    for (const s of Object.values(out.practice)) expect(s.errors).toEqual([]);
    expect((await db.select({ n: count() }).from(schema.decisions))[0]!.n).toBe(50);

    // 3 multi-instance disputes (3 + 2 + 2 decisions) collapse to 3 groups; the shared number of two
    // different courts stays two disputes -> 50 - 2 - 1 - 1 = 46 groups
    const groups = new Set((await db.select({ g: schema.decisions.caseGroupId }).from(schema.decisions)).map((r) => r.g));
    expect(groups.size).toBe(46);
    const shared = await db.select().from(schema.decisions).where(eq(schema.decisions.caseNumber, "2-1500/2022"));
    expect(shared).toHaveLength(2);
    expect(new Set(shared.map((r) => r.caseGroupId)).size).toBe(2);

    // the import refreshes the planner statistics without embeddings too
    const [stats] = rowsOf<{ n: number }>(await db.execute(sql`select reltuples::int as n from pg_class where relname = 'chunks'`));
    expect(stats!.n).toBeGreaterThan(0);

    // legislation: one act, two editions (the changed chain has revisions with closed valid_to)
    expect(out.legislation).toMatchObject({ acts: 1, errors: [] });
    expect((await db.select({ n: count() }).from(schema.acts))[0]!.n).toBe(1);
    const revs = await db.select().from(schema.provisions).where(eq(schema.provisions.path, "art:26/part:1/item:2"));
    expect(revs).toHaveLength(2);
    expect(revs.filter((r) => r.validTo === null)).toHaveLength(1);
    expect(revs.map((r) => r.text).sort()).toEqual(["новая формулировка;", "старая формулировка;"]);
  });

  it("a second run is idempotent", async () => {
    const before = {
      decisions: (await db.select({ n: count() }).from(schema.decisions))[0]!.n,
      chunks: (await db.select({ n: count() }).from(schema.chunks))[0]!.n,
      provisions: (await db.select({ n: count() }).from(schema.provisions))[0]!.n,
    };
    const out = (await runIngestCli(["--sample"], { db, registry, log: () => {} })) as unknown as Out;
    for (const s of Object.values(out.practice)) expect(s).toMatchObject({ inserted: 0, duplicates: s.fetched });
    expect(out.legislation).toMatchObject({ revisions: 0, errors: [] });
    expect({
      decisions: (await db.select({ n: count() }).from(schema.decisions))[0]!.n,
      chunks: (await db.select({ n: count() }).from(schema.chunks))[0]!.n,
      provisions: (await db.select({ n: count() }).from(schema.provisions))[0]!.n,
    }).toEqual(before);
    expect((await db.select({ n: count() }).from(schema.acts))[0]!.n).toBe(1);
  });

  it("without DATABASE_URL it uses an in-memory PGlite; --embed/--extract are refused", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const logs: unknown[][] = [];
      const out = (await runIngestCli(["--sample"], { registry, log: (...a) => void logs.push(a) })) as unknown as Out;
      expect(out.decisions).toBe(50);
      expect(Object.values(out.practice).reduce((n, s) => n + s.inserted, 0)).toBe(50);
      expect(String(logs[0]![0])).toMatch(/in-memory PGlite/);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
    await expect(runIngestCli(["--sample", "--extract"], { db, registry, log: () => {} })).rejects.toThrow(/--sample only imports/);
  });
});
