import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { schema } from "@/core/db";
import { EMBEDDING_DIM } from "@/core/db/columns";
import { syncPlugins } from "@/core/db/sync-plugins";
import { getRegistry } from "@/plugins/registry";
import { createTestDb } from "@/core/ingest/practice/testing";
import type { AnyDb } from "@/core/ingest/practice/store";
import { fuseRrf } from "./hybrid";
import { listActTitles, searchLegislation } from "./legislation";
import type { Embedder, RetrievalDb } from "./types";

const unit = (i: number, noise = 0) => {
  const v = new Array<number>(EMBEDDING_DIM).fill(0);
  v[i] = 1;
  v[EMBEDDING_DIM - 1] = noise;
  return v;
};
const stub = (v: number[] | Error): Embedder => ({
  model: "stub",
  dim: EMBEDDING_DIM,
  embed: async () => {
    if (v instanceof Error) throw v;
    return [v];
  },
});

describe("fuseRrf", () => {
  it("sums reciprocal ranks and puts items found by both lists first", () => {
    const r = fuseRrf([["a", "b", "c"], ["c", "d"]]);
    expect(r.map((x) => x.id)).toEqual(["c", "a", "b", "d"]);
    expect(r[0]!.score).toBeCloseTo(1 / 63 + 1 / 61);
  });
});

describe("searchLegislation hybrid", () => {
  let db: RetrievalDb;
  let close: () => Promise<void>;
  beforeAll(async () => {
    const t = await createTestDb();
    db = t.db as unknown as RetrievalDb;
    close = t.close;
    await syncPlugins(t.db as never, getRegistry());
    const [act] = await (t.db as unknown as AnyDb)
      .insert(schema.acts)
      .values({ jurisdiction: "ru", externalId: "h1", kind: "code", title: "Кодекс", shortTitle: "К" })
      .returning();
    const row = (n: number, text: string, emb: number[] | null) =>
      ({ actId: act!.id, jurisdiction: "ru", path: `art:${n}`, label: `ст. ${n}`, text, validFrom: "2020-01-01", contentHash: `h${n}`, ftsConfig: "russian", embedding: emb }) as never;
    await (t.db as unknown as AnyDb).insert(schema.provisions).values([
      row(1, "Границы участка определяются межеванием.", unit(0)), // fts + near
      row(2, "Описание местоположения без ключевых слов.", unit(0, 0.1)), // vector only, near
      row(3, "Совсем другое по смыслу.", unit(1)), // vector only, far (dist 1)
      row(4, "Границы участка в другом контексте.", null), // fts only
    ]);
  });
  afterAll(async () => close());

  const run = (embedder?: Embedder) => searchLegislation("границы участка", "ru", "civil/land", {}, { db, embedder });

  it("fuses FTS and vector, drops far vector-only hits", async () => {
    const res = await run(stub(unit(0)));
    expect(res.map((r) => `${r.label}:${r.via}`)).toEqual(["ст. 1:fts+vector", "ст. 4:fts", "ст. 2:vector"]);
    expect(res[0]!.dist).toBeCloseTo(0, 3);
  });

  it("falls back to FTS when the embedder fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await run(stub(new Error("boom")));
    expect(res.map((r) => `${r.label}:${r.via}`).sort()).toEqual(["ст. 1:fts", "ст. 4:fts"]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("is FTS-only without an embedder", async () => {
    const res = await run(undefined);
    expect(res.every((r) => r.via === "fts")).toBe(true);
    expect(res).toHaveLength(2);
  });

  it("fetches all explicit articles with one query, in the requested order", async () => {
    const execute = vi.spyOn(db, "execute");
    const refs = [{ act: "К", article: "3" }, { act: "Кодекс", article: "ст. 2" }, { act: "К", article: "99" }];
    const res = await searchLegislation("границы участка", "ru", "civil/land", { refs }, { db, queryVector: Promise.resolve(null) });
    expect(execute).toHaveBeenCalledTimes(2); // articles + FTS
    expect(res.slice(0, 2).map((r) => `${r.label}:${r.via}`)).toEqual(["ст. 3:ref", "ст. 2:ref"]);
    expect(res.slice(2).map((r) => `${r.label}:${r.via}`).sort()).toEqual(["ст. 1:fts", "ст. 4:fts"]);
    execute.mockRestore();
  });

  it("searches by the first 400 characters only: ranking a long text would block the database", async () => {
    const byWords = (text: string) => searchLegislation(text, "ru", "civil/land", {}, { db, queryVector: Promise.resolve(null) });
    expect(await byWords("договор ".repeat(40) + "границы участка")).not.toHaveLength(0);
    expect(await byWords("договор ".repeat(50) + "границы участка")).toHaveLength(0);
  });

  it("caches act titles until the TTL expires", async () => {
    const execute = vi.spyOn(db, "execute");
    const now = vi.spyOn(Date, "now");
    const start = Date.now();
    expect(await listActTitles("ru", { db })).toEqual(["К"]);
    expect(await listActTitles("ru", { db })).toEqual(["К"]);
    expect(execute).toHaveBeenCalledTimes(1);
    now.mockReturnValue(start + 11 * 60_000);
    await listActTitles("ru", { db });
    expect(execute).toHaveBeenCalledTimes(2);
    now.mockRestore();
    execute.mockRestore();
  });
});
