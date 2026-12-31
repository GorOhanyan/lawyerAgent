import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { EMBEDDING_DIM } from "@/core/db/columns";
import { upsertDecision } from "@/core/ingest/practice";
import { createTestDb } from "@/core/ingest/practice/testing";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestClient, MockProvider } from "@/core/llm/testing";
import type { ParsedQuery, QueryFilters } from "@/core/types";
import { getRegistry, type RawDecision } from "@/plugins/registry";
import {
  embedChunks,
  expandQuery,
  filterRelevant,
  getEmbedder,
  getReranker,
  HttpEmbedder,
  HttpReranker,
  hybridSearch,
  llmJudge,
  rankedCaseIds,
  searchByProvisions,
  searchLegislation,
  searchPassages,
  searchUntilSaturation,
  type Candidate,
  type Embedder,
  type RetrievalDb,
} from "./index";

const J = "ru";
const D = "civil/land";
const filters: QueryFilters = { jurisdiction: J, domain: D };

/** Concept buckets: words from one bucket share a dimension -> "semantic" similarity without a network. */
const CONCEPTS = [["межеван", "границ", "демаркац"], ["сервитут", "проход", "проезд"], ["аренд", "наём", "найм"]];
class FakeEmbedder implements Embedder {
  readonly model = "fake";
  readonly dim = EMBEDDING_DIM;
  calls: { n: number; kind: string }[] = [];
  async embed(texts: string[], kind: "query" | "document") {
    this.calls.push({ n: texts.length, kind });
    return texts.map((t) => {
      const v = new Array<number>(EMBEDDING_DIM).fill(0);
      CONCEPTS.forEach((words, i) => {
        if (words.some((w) => t.toLowerCase().includes(w))) v[i] = 1;
      });
      v[EMBEDDING_DIM - 1] = 0.01;
      return v;
    });
  }
}

let db: AnyDb;
let close: () => Promise<void>;
const rdb = () => db as unknown as RetrievalDb;
const ids: Record<string, string> = {};

const up = async (key: string, o: Partial<RawDecision> & { caseNumber: string; text: string }) => {
  const r = await upsertDecision(
    {
      externalId: o.caseNumber,
      court: "Районный суд",
      instance: "first",
      decisionDate: "2023-03-01",
      ...o,
      jurisdiction: J,
      domain: D,
    } as never,
    { db, registry: getRegistry() },
  );
  ids[key] = r.id;
};

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await syncPlugins(db as never, getRegistry());
  await up("fence", {
    caseNumber: "2-1/2023",
    text: "Суд обязал ответчика перенести забор, самовольно занявший часть участка истца.",
    region: "Москва",
  });
  await up("survey", {
    caseNumber: "2-2/2021",
    text: "Результаты межевания оспорены, граница участка установлена заново.",
    instance: "appeal",
    decisionDate: "2021-06-01",
    region: "Тверь",
  });
  await up("easement", {
    caseNumber: "2-3/2022",
    text: "Истец просил установить сервитут для проезда к дому.",
    decisionDate: "2022-01-10",
    region: "Москва",
  });
  await up("lease", { caseNumber: "2-4/2020", text: "Спор об арендной плате по договору аренды земли.", decisionDate: "2020-05-05" });
});
afterAll(() => close());

describe("embedChunks", () => {
  it("embeds only missing chunks and is idempotent", async () => {
    const e = new FakeEmbedder();
    const first = await embedChunks({ jurisdiction: J, batchSize: 2 }, { db: rdb(), embedder: e });
    expect(first.embedded).toBe(4);
    expect(e.calls.every((c) => c.kind === "document")).toBe(true);
    const second = await embedChunks({}, { db: rdb(), embedder: e });
    expect(second.embedded).toBe(0);
    expect(e.calls).toHaveLength(2); // no extra calls on the re-run
    // a new chunk gets embedded alone
    await up("late", { caseNumber: "2-5/2023", text: "Новое дело про границу участка." });
    expect((await embedChunks({}, { db: rdb(), embedder: e })).embedded).toBe(1);
    const nulls = await db.select().from(schema.chunks).where(eq(schema.chunks.domain, D));
    expect(nulls.every((c) => c.embedding !== null)).toBe(true);
  });
});

describe("hybridSearch", () => {
  const search = (q: string, f: QueryFilters = filters, opts = {}) =>
    hybridSearch(q, f, opts, { db: rdb(), embedder: new FakeEmbedder(), reranker: null });

  it("finds by Russian word forms (BM25 / stemming)", async () => {
    const res = await search("заборов");
    expect(res[0]?.decisionId).toBe(ids.fence);
    expect(res[0]!.via).toContain("fts");
    const sn = res[0]!.snippet!;
    const [row] = await db.select().from(schema.decisions).where(eq(schema.decisions.id, ids.fence!));
    expect(row!.text.slice(sn.startOffset, sn.endOffset)).toBe(sn.text);
  });

  it("finds by meaning with no shared words (vector)", async () => {
    const res = await search("демаркация смежных владений");
    expect(res.map((r) => r.decisionId)).toContain(ids.survey);
    const hit = res.find((r) => r.decisionId === ids.survey)!;
    expect(hit.via).toEqual(["vector"]);
    expect(res.slice(0, 2).map((r) => r.decisionId).sort()).toEqual([ids.survey, ids.late].sort()); // same concept first
  });

  it("filters by period, instance, region", async () => {
    const q = "участок граница сервитут забор аренда";
    const all = (await search(q)).map((r) => r.decisionId);
    expect(all).toEqual(expect.arrayContaining([ids.fence, ids.survey, ids.easement]));
    const period = await search(q, { ...filters, period: { from: "2022-01-01", to: "2023-12-31" } });
    expect(period.map((r) => r.decisionId).sort()).toEqual([ids.fence, ids.easement, ids.late].sort());
    const inst = await search(q, { ...filters, instances: ["appeal"] });
    expect(inst.map((r) => r.decisionId)).toEqual([ids.survey]);
    const reg = await search(q, { ...filters, regions: ["Москва"] });
    expect(reg.map((r) => r.decisionId).sort()).toEqual([ids.fence, ids.easement].sort());
  });

  it("is scoped by jurisdiction and domain", async () => {
    expect(await search("забор", { jurisdiction: J, domain: "civil/housing" })).toEqual([]);
  });

  it("reranker reorders and keeps snippets", async () => {
    const res = await hybridSearch("участок", filters, {}, {
      db: rdb(),
      embedder: new FakeEmbedder(),
      reranker: {
        rerank: async (_q, docs) => [...docs].reverse().map((d, i) => ({ id: d.id, score: 1 - i * 0.1 })),
      },
    });
    expect(res[0]!.via).toContain("rerank");
    expect(res[0]!.snippet).toBeDefined();
  });
});

describe("searchByProvisions", () => {
  it("returns decisions where the provision was applied, with filters", async () => {
    const [prov] = await db.insert(schema.provisions).values(await provisionRow()).returning();
    for (const key of ["fence", "survey"] as const) {
      const [card] = await db
        .insert(schema.caseCards)
        .values({ decisionId: ids[key]!, jurisdiction: J, domain: D, data: {} })
        .returning();
      await db.insert(schema.cardProvisions).values({
        cardId: card!.id,
        jurisdiction: J,
        provisionId: prov!.id,
        rawRef: "ст. 60 ЗК РФ",
        quote: "ст. 60",
        startOffset: 0,
        endOffset: 6,
      });
    }
    const all = await searchByProvisions([prov!.id], filters, {}, { db: rdb() });
    expect(all.map((c) => c.decisionId).sort()).toEqual([ids.fence, ids.survey].sort());
    expect(all[0]!.via[0]).toBe(`provision:${prov!.id}`);
    const byRef = await searchByProvisions(["ст. 60"], { ...filters, instances: ["appeal"] }, {}, { db: rdb() });
    expect(byRef.map((c) => c.decisionId)).toEqual([ids.survey]);
    expect(await searchByProvisions(["ст. 999"], filters, {}, { db: rdb() })).toEqual([]);
  });
});

async function provisionRow() {
  const [act] = await db
    .insert(schema.acts)
    .values({ jurisdiction: J, externalId: "zk", kind: "code", title: "Земельный кодекс" })
    .returning();
  return { actId: act!.id, jurisdiction: J, label: "ст. 60", path: "60", text: "Восстановление положения", validFrom: "2001-01-01", contentHash: "h60", ftsConfig: "russian" } as never;
}

describe("filterRelevant", () => {
  const q = { text: "забор на участке", filters, features: [], topics: [], provisions: [] } as ParsedQuery;
  const cand = (decisionId: string, score: number): Candidate => ({ decisionId, score, via: ["fts"] });

  it("drops candidates below the threshold (from env) and keeps the rest with p", async () => {
    const pOf: Record<string, number> = { [ids.fence!]: 0.9, [ids.survey!]: 0.4, [ids.easement!]: 0.5 };
    const judge = async (_q: ParsedQuery, _c: string, c: Candidate) => pOf[c.decisionId]!;
    const cands = [cand(ids.fence!, 3), cand(ids.survey!, 2), cand(ids.easement!, 1)];
    const def = await filterRelevant(q, cands, { db: rdb(), judge, threshold: 0.5 });
    expect(def.map((c) => [c.decisionId, c.p])).toEqual([[ids.fence, 0.9], [ids.easement, 0.5]]);
    process.env.RELEVANCE_THRESHOLD = "0.45";
    try {
      expect((await filterRelevant(q, cands, { db: rdb(), judge })).length).toBe(2);
      process.env.RELEVANCE_THRESHOLD = "0.95";
      expect(await filterRelevant(q, cands, { db: rdb(), judge })).toEqual([]);
    } finally {
      delete process.env.RELEVANCE_THRESHOLD;
    }
  });

  it("limits judged candidates to the best maxCandidates and keeps a case when the judge fails", async () => {
    const seen: string[] = [];
    const judge = async (_q: ParsedQuery, _c: string, c: Candidate) => {
      seen.push(c.decisionId);
      if (c.decisionId === ids.survey) throw new Error("boom");
      return 1;
    };
    const res = await filterRelevant(q, [cand(ids.fence!, 3), cand(ids.survey!, 2), cand(ids.easement!, 1)], {
      db: rdb(),
      judge,
      maxCandidates: 2,
    });
    expect(seen.sort()).toEqual([ids.fence, ids.survey].sort());
    expect(res.map((r) => r.decisionId).sort()).toEqual([ids.fence, ids.survey].sort());
  });

  it("counts failed judgements in stats (all judges down -> fallbacks == judged)", async () => {
    const stats = { judged: 0, fallbacks: 0 };
    const judge = async () => {
      throw new Error("judge down");
    };
    const res = await filterRelevant(q, [cand(ids.fence!, 3), cand(ids.survey!, 2)], { db: rdb(), judge, stats, log: () => {} });
    expect(res).toHaveLength(2); // kept at the threshold (completeness) ...
    expect(stats).toEqual({ judged: 2, fallbacks: 2 }); // ... but the bypass is visible
  });

  it("defaults to 40 candidates and 20 parallel judges", async () => {
    let active = 0;
    let peak = 0;
    let calls = 0;
    const judge = async () => {
      calls++;
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return 1;
    };
    const candidates = Array.from({ length: 45 }, (_, index) => cand(ids.fence!, 45 - index));
    const res = await filterRelevant(q, candidates, { db: rdb(), judge });
    expect(res).toHaveLength(40);
    expect(calls).toBe(40);
    expect(peak).toBe(20);
  });

  it("default judge goes through LlmClient.decide (chat fallback) and maps the answer", async () => {
    const provider = new MockProvider({ "vendor-d/decide": { answer: "yes", p: 0.8 } });
    const { llm, logger } = createTestClient(provider);
    const llmMod = await import("@/core/llm");
    const spy = (await import("vitest")).vi.spyOn(llmMod, "getLlm").mockResolvedValue(llm);
    try {
      const p = await llmJudge()(q, "текст", cand(ids.fence!, 1));
      expect(p).toBeCloseTo(0.8);
      expect(logger.records[0]).toMatchObject({ purpose: "retrieval.relevance" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("searchUntilSaturation", () => {
  const q = { text: "основной запрос", filters, features: [], topics: [], provisions: [] } as ParsedQuery;
  const mk = (id: string): Candidate => ({ decisionId: id, score: 1, via: ["fts"] });

  it("runs 2+ rounds and stops when a round adds too little", async () => {
    // round1: base + v1 + v2 ; round2: v3,v4,v5 ; round3: v6.. (nothing new)
    const byQuery: Record<string, string[]> = {
      "основной запрос": ["a", "b", "c"],
      v1: ["b", "d"],
      v2: ["e"],
      v3: ["f", "g"],
      v4: ["a"],
      v5: [],
      v6: ["a", "b"],
      v7: [],
      v8: ["a"],
    };
    const logs: string[] = [];
    const searched: string[] = [];
    const res = await searchUntilSaturation(q, {
      expander: async () => ["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v1"],
      search: async (query) => {
        searched.push(query);
        return (byQuery[query] ?? []).map(mk);
      },
      filter: async (_q, cands) => cands.map((c) => ({ ...c, p: 0.9 })),
      log: (m) => logs.push(m),
      minGain: 0.1,
    });
    expect(res.stats.rounds).toBe(3);
    expect(res.stats.stoppedBy).toBe("saturated");
    expect(res.stats.roundGains!.length).toBe(3);
    expect(res.stats.roundGains![0]).toBe(1);
    expect(res.stats.roundGains![2]).toBe(0);
    expect(res.cases.map((c) => c.decisionId).sort()).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(res.stats).toMatchObject({ relevant: 7, checked: 7, lastRoundGain: 0 });
    expect(res.stats.queries).toEqual(["основной запрос", "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8"]);
    expect(searched).not.toContain("v9");
    expect(logs[0]).toContain("reformulations");
    expect(logs.filter((l) => l.startsWith("round")).length).toBe(3);
  });

  it("does not re-judge already checked candidates and includes provision hits", async () => {
    const judged: string[] = [];
    const res = await searchUntilSaturation({ ...q, provisions: ["ст. 60"] }, {
      expander: async () => ["v1", "v2", "v3"],
      search: async (query) => (query === "v1" ? [mk("a"), mk("x")] : [mk("a")]),
      searchProvisions: async () => [{ decisionId: "p1", score: 1, via: ["provision:ст. 60"] }],
      filter: async (_q, cands) => {
        judged.push(...cands.map((c) => c.decisionId));
        return cands.map((c) => ({ ...c, p: 0.7 }));
      },
      log: () => {},
      variantsPerRound: 2,
    });
    expect(judged.sort()).toEqual(["a", "p1", "x"]);
    expect(res.stats.rounds).toBe(2);
    expect(res.cases.find((c) => c.decisionId === "p1")?.via[0]).toContain("provision");
  });

  it("exposes judge fallbacks in SaturationStats when the default filter's judge fails", async () => {
    const { stats } = await searchUntilSaturation(q, {
      expander: async () => [],
      search: async () => [mk(ids.fence!), mk(ids.survey!)],
      db: rdb(),
      judge: async () => {
        throw new Error("judge down");
      },
      log: () => {},
    });
    expect(stats).toMatchObject({ checked: 2, judged: 2, judgeFallbacks: 2 });
  });

  it("reports as checked only the decisions the filter really judged, not every candidate found", async () => {
    const { stats } = await searchUntilSaturation(q, {
      expander: async () => [],
      search: async () => [mk(ids.fence!), mk(ids.survey!), mk(ids.easement!), mk(ids.lease!)],
      db: rdb(),
      judge: async () => 1,
      maxCandidates: 1,
      log: () => {},
    });
    expect(stats).toMatchObject({ checked: 1, relevant: 1, judged: 1 });
  });

  it("survives a failing expander and respects maxRounds", async () => {
    const res = await searchUntilSaturation(q, {
      expander: async () => {
        throw new Error("llm down");
      },
      search: async () => [mk("a")],
      filter: async (_q, c) => c.map((x) => ({ ...x, p: 1 })),
      log: () => {},
    });
    expect(res.stats.rounds).toBe(1);
    expect(res.stats.stoppedBy).toBe("exhausted");
    expect(rankedCaseIds(res.cases)).toEqual(["a"]);
  });

  it("defaults to three rounds and reports search/filter progress", async () => {
    const stages: string[] = [];
    let n = 0;
    const res = await searchUntilSaturation(q, {
      expander: async () => ["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9"],
      search: async () => [mk(`new-${n++}`)],
      filter: async (_q, candidates) => candidates.map((candidate) => ({ ...candidate, p: 1 })),
      onProgress: (stage) => void stages.push(stage),
      log: () => {},
    });
    expect(res.stats).toMatchObject({ rounds: 3, stoppedBy: "max_rounds" });
    expect(stages).toEqual(["search", "filter", "search", "filter", "search", "filter"]);
  });

  it("expandQuery uses the llm client (mocked)", async () => {
    const provider = new MockProvider({ "vendor-a/extract": { queries: ["один запрос", "второй запрос"] } });
    const { llm } = createTestClient(provider);
    expect(await expandQuery(q, { llm })).toEqual(["один запрос", "второй запрос"]);
  });
});

describe("providers over HTTP (fake fetch)", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const vec = () => new Array<number>(EMBEDDING_DIM).fill(0.1);

  it("voyage / cohere embedder request shapes", async () => {
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      seen.push({ url, body });
      return url.includes("voyage") ? json({ data: [{ index: 0, embedding: vec() }] }) : json({ embeddings: { float: [vec()] } });
    }) as unknown as typeof fetch;
    await new HttpEmbedder({ provider: "voyage", model: "m", apiKey: "k" }, EMBEDDING_DIM, f).embed(["x"], "query");
    await new HttpEmbedder({ provider: "cohere", model: "m", apiKey: "k" }, EMBEDDING_DIM, f).embed(["x"], "document");
    expect(seen[0]!.body).toMatchObject({ input_type: "query", output_dimension: EMBEDDING_DIM });
    expect(seen[1]!.body).toMatchObject({ input_type: "search_document" });
  });

  it("rejects wrong dimension and reranks with cohere", async () => {
    const bad = (async () => json({ data: [{ index: 0, embedding: [1, 2] }] })) as unknown as typeof fetch;
    await expect(
      new HttpEmbedder({ provider: "voyage", model: "m", apiKey: "k" }, EMBEDDING_DIM, bad).embed(["x"], "query"),
    ).rejects.toThrow(/dim/);
    const f = (async () => json({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }] })) as unknown as typeof fetch;
    const r = await new HttpReranker({ provider: "cohere", model: "m", apiKey: "k" }, f).rerank("q", [
      { id: "a", text: "1" },
      { id: "b", text: "2" },
    ]);
    expect(r).toEqual([{ id: "b", score: 0.9 }, { id: "a", score: 0.2 }]);
  });

  it("retries server errors and timeouts, but not a refused request", async () => {
    const cfg = { provider: "voyage", model: "m", apiKey: "k", queryTimeoutMs: 30 };
    const ok = () => json({ data: [{ index: 0, embedding: vec() }] });
    const hang = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    const run = async (answers: ((init: RequestInit) => Response | Promise<Response>)[]) => {
      let calls = 0;
      const f = (async (_url: string, init: RequestInit) => answers[calls++]!(init)) as unknown as typeof fetch;
      const result = await new HttpEmbedder(cfg, EMBEDDING_DIM, f).embed(["x"], "query").then(() => "ok", (e: Error) => e.message);
      return { calls, result };
    };
    expect(await run([() => new Response("busy", { status: 503 }), ok])).toEqual({ calls: 2, result: "ok" });
    expect(await run([hang, ok])).toEqual({ calls: 2, result: "ok" });
    expect(await run([hang, hang])).toMatchObject({ calls: 2, result: expect.stringMatching(/timeout/i) });
    expect(await run([() => new Response("bad key", { status: 401 })])).toMatchObject({ calls: 1, result: expect.stringContaining("401") });
  });

  it("factories read env", () => {
    expect(() => getEmbedder({})).toThrow(/EMBEDDINGS_PROVIDER/);
    expect(() => getReranker({})).toThrow(/RERANK_PROVIDER/);
    const e = getEmbedder({ EMBEDDINGS_PROVIDER: "voyage", EMBEDDINGS_MODEL: "voyage-3", EMBEDDINGS_API_KEY: "k" });
    expect(e).toMatchObject({ model: "voyage-3", dim: EMBEDDING_DIM });
  });
});

describe("searchPassages (quick chat)", () => {
  it("returns decisions with their best chunks, offsets valid, vector distance exposed", async () => {
    const groups = await searchPassages("межевание границ участка", filters, { limit: 5, perDecision: 2 }, { db: rdb(), embedder: new FakeEmbedder() });
    expect(groups.length).toBeGreaterThan(0);
    const g = groups.find((x) => x.decisionId === ids.survey)!;
    expect(g.passages.length).toBeLessThanOrEqual(2);
    const [row] = await db.select().from(schema.decisions).where(eq(schema.decisions.id, ids.survey!));
    for (const p of g.passages) expect(row!.text.slice(p.startOffset, p.endOffset)).toBe(p.text);
    expect(g.passages[0]!.dist).not.toBeNull();
    expect(await searchPassages("забор", { jurisdiction: J, domain: "civil/housing" }, {}, { db: rdb(), embedder: new FakeEmbedder() })).toEqual([]);
  });
});

describe("searchLegislation (quick chat)", () => {
  it("finds articles in force today by FTS, skips sub-parts and expired editions, honours explicit refs", async () => {
    const [act] = await db.insert(schema.acts).values({ jurisdiction: J, externalId: "zk2", kind: "code", title: "Тестовый кодекс", shortTitle: "ТК-Т" }).returning();
    const row = (path: string, label: string, text: string, from: string, to: string | null, hash: string) =>
      ({ actId: act!.id, jurisdiction: J, path, label, text, validFrom: from, validTo: to, contentHash: hash, ftsConfig: "russian" }) as never;
    await db.insert(schema.provisions).values([
      row("art:5", "ст. 5", "Границы земельного участка уточняются при межевании.", "2020-01-01", null, "a5"),
      row("art:5/part:1", "ч. 1 ст. 5", "Границы земельного участка уточняются при межевании.", "2020-01-01", null, "a5p"),
      row("art:6", "ст. 6", "Старая редакция о границах земельного участка.", "2010-01-01", "2015-01-01", "a6old"),
      row("art:7", "ст. 7", "Совсем другая норма об аренде.", "2020-01-01", null, "a7"),
    ]);
    const res = await searchLegislation("границы земельного участка", J, D, {}, { db: rdb() });
    expect(res.map((r) => r.label)).toEqual(["ст. 5"]);
    expect(res[0]).toMatchObject({ act: "ТК-Т", via: "fts" });
    await db.insert(schema.provisions).values([row("art:8.1", "ст. 8.1", "Залог.", "2020-01-01", null, "a81"), row("art:8.1-1", "ст. 8.1-1", "Поручительство.", "2020-01-01", null, "a811")]);
    const hyphenated = await searchLegislation("границы земельного участка", J, D, { refs: [{ act: "ТК-Т", article: "ст. 8.1-1" }] }, { db: rdb() });
    expect(hyphenated[0]).toMatchObject({ label: "ст. 8.1-1", via: "ref" });
    const withRef = await searchLegislation("границы земельного участка", J, D, { refs: [{ act: "ТК-Т", article: "7" }] }, { db: rdb() });
    expect(withRef.map((r) => `${r.label}:${r.via}`)).toEqual(["ст. 7:ref", "ст. 5:fts"]);
    expect(await searchLegislation("границы", J, D, { date: "2012-06-01" }, { db: rdb() }).then((r) => r.map((x) => x.label))).toEqual(["ст. 6"]);
  });
});
