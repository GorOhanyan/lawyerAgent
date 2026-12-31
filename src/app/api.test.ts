import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleExportReport, handleGetQueryStatus, handleGetReport, handleQuery } from "@/app/_lib/handlers";
import { resetLimits } from "@/app/_lib/limits";
import { enqueueReportAnswer } from "@/app/_lib/queue";
import { queryIdFor, runQuery } from "@/app/_lib/reports";
import { ReviewError, listReviewItems, resolveReviewItem } from "@/app/_lib/review";
import { D, J, QUESTION, pipelineProvider, seedCards, type Seed } from "@/core/analytics/fixtures";
import { schema } from "@/core/db";
import { EMBEDDING_DIM } from "@/core/db/columns";
import { upsertDecision } from "@/core/ingest/practice";
import { createTestClient } from "@/core/llm/testing";
import type { Embedder } from "@/core/retrieval";
import { updateReportProgress } from "@/core/synthesis/progress";
import { OPINION_DISCLAIMER, Report } from "@/core/types";
import { getRegistry } from "@/plugins/registry";
import { ReportBusyError, answerOnce } from "@/worker/tasks";
import { handleMcp } from "./api/mcp/server";
import type { McpDeps } from "./api/mcp/tools";

// The in-process queue must never reach the real pipeline here.
vi.mock("@/worker/tasks", async (original) => ({ ...(await original<typeof import("@/worker/tasks")>()), answerOnce: vi.fn() }));

let seed: Seed;
let deps: McpDeps;

class FlatEmbedder implements Embedder {
  readonly model = "flat";
  readonly dim = EMBEDDING_DIM;
  async embed(texts: string[]) {
    return texts.map(() => new Array<number>(EMBEDDING_DIM).fill(0.01));
  }
}

beforeAll(async () => {
  seed = await seedCards();
  const { llm } = createTestClient(pipelineProvider());
  deps = {
    db: seed.db,
    llm,
    enqueue: async () => null,
    embedder: new FlatEmbedder(),
    reranker: null,
    // retrieval is stubbed: every seeded decision is "relevant"
    retrieve: async () => ({
      cases: Object.values(seed.decisions).map((decisionId) => ({ decisionId, score: 1, via: ["fts"], p: 0.9 })),
      stats: { rounds: 1, checked: 20, relevant: Object.keys(seed.decisions).length, lastRoundGain: 0 },
    }),
  };
});
afterAll(() => seed.close());

const post = (path: string, body: unknown) =>
  new Request(`http://t${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("POST /api/query and status polling", () => {
  it("returns query_id immediately, folds concurrent duplicates and exposes every status", async () => {
    const input = { text: `${QUESTION} Асинхронный веб-запрос.`, jurisdiction: J, domain: D, instances: ["first" as const] };
    const enqueue = vi.fn(async () => null);
    const asyncDeps = { ...deps, enqueue };
    const [first, second] = await Promise.all([
      handleQuery(post("/api/query", input), asyncDeps),
      handleQuery(post("/api/query", input), asyncDeps),
    ]);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const body = await first.json();
    expect((await second.json()).query_id).toBe(body.query_id);
    expect(body).toMatchObject({ report_id: body.query_id, status: "queued", stage: "queued" });
    expect(body.report).toBeUndefined();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect((await seed.db.select().from(schema.reports).where(eq(schema.reports.queryId, body.query_id)))).toHaveLength(1);
    const [q] = await seed.db.select().from(schema.queries).where(eq(schema.queries.id, body.query_id));
    expect(q).toMatchObject({ channel: "web", jurisdiction: J, domain: D });
    expect(q!.filters).toMatchObject({ instances: ["first"] });

    expect(((await (await handleGetQueryStatus(body.query_id, deps)).json()).status)).toBe("queued");
    expect((await handleExportReport(body.report_id, deps)).status).toBe(409);
    await updateReportProgress(body.report_id, "filter", deps);
    const processing = await (await handleGetQueryStatus(body.query_id, deps)).json();
    expect(processing).toMatchObject({ status: "processing", stage: "filter", report_id: body.report_id });

    const stored = await runQuery(input, "web", deps);
    expect(Report.safeParse(stored.report).success).toBe(true);
    expect(stored.report.scenarios.length).toBeGreaterThan(0);
    const completed = await (await handleGetQueryStatus(body.query_id, deps)).json();
    expect(completed).toMatchObject({ status: "completed", stage: "done", report_id: stored.report_id });
    expect((await handleGetQueryStatus(crypto.randomUUID(), deps)).status).toBe(404);
    expect((await handleGetQueryStatus("bad-id", deps)).status).toBe(404);
  });

  it("concurrent synchronous callers wait for one pipeline owner", async () => {
    const input = { text: `${QUESTION} Одновременный MCP.`, jurisdiction: J, domain: D };
    const answer = vi.fn(async (queryId: string) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const report: Report = {
        query: input.text,
        jurisdiction: J,
        domain: D,
        scenarios: [],
        uncovered_scenarios: [],
        limitations: { checked: 0, relevant: 0, period: { from: null, to: null }, regions: [], instances: [], missing_sources: [], low_data: [], notes: [] },
        claims: [],
      };
      await seed.db.update(schema.reports).set({ report: report as unknown as Record<string, unknown>, status: "verified", text: "ok" }).where(eq(schema.reports.id, queryId));
      return { reportId: queryId };
    });
    const [a, b] = await Promise.all([runQuery(input, "mcp", { ...deps, answer }), runQuery(input, "mcp", { ...deps, answer })]);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(a.report_id).toBe(b.report_id);
    expect((await seed.db.select().from(schema.reports).where(eq(schema.reports.queryId, a.query_id)))).toHaveLength(1);
  });

  it("400 on invalid input, malformed JSON and unknown scope; no query is written", async () => {
    const before = (await seed.db.select().from(schema.queries)).length;
    expect((await handleQuery(post("/api/query", { text: "?", jurisdiction: J, domain: D }), deps)).status).toBe(400);
    expect((await handleQuery(post("/api/query", { text: QUESTION, jurisdiction: J, domain: "bad" }), deps)).status).toBe(400);
    expect((await handleQuery(post("/api/query", { text: QUESTION, jurisdiction: J, domain: D, period_from: "2024-01-01", period_to: "2020-01-01" }), deps)).status).toBe(400);
    expect((await handleQuery(post("/api/query", "{oops"), deps)).status).toBe(400);
    const unknown = await handleQuery(post("/api/query", { text: QUESTION, jurisdiction: "zz", domain: D }), deps);
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toBe("unknown_scope");
    expect((await seed.db.select().from(schema.queries)).length).toBe(before);
  });

  it("M-5: 413 for a body over 100 KB (declared or streamed), 400 for >50 regions/instances or long strings; nothing is written", async () => {
    const before = (await seed.db.select().from(schema.queries)).length;
    const base = { text: QUESTION, jurisdiction: J, domain: D };
    const big = JSON.stringify({ ...base, regions: ["x".repeat(150)], pad: "y".repeat(101 * 1024) });
    expect((await handleQuery(post("/api/query", big), deps)).status).toBe(413);
    const lying = new Request("http://t/api/query", { method: "POST", headers: { "content-length": "10" }, body: big });
    expect((await handleQuery(lying, deps)).status).toBe(413);
    const declared = new Request("http://t/api/query", { method: "POST", headers: { "content-length": String(200 * 1024) }, body: "{}" });
    expect((await handleQuery(declared, deps)).status).toBe(413);

    const regions = Array.from({ length: 51 }, (_, i) => `Регион ${i}`);
    expect((await handleQuery(post("/api/query", { ...base, regions }), deps)).status).toBe(400);
    expect((await handleQuery(post("/api/query", { ...base, instances: Array(51).fill("first") }), deps)).status).toBe(400);
    expect((await handleQuery(post("/api/query", { ...base, regions: ["я".repeat(201)] }), deps)).status).toBe(400);
    expect((await seed.db.select().from(schema.queries)).length).toBe(before);

    const ok = await handleQuery(post("/api/query", { ...base, regions: regions.slice(0, 50) }), deps);
    expect(ok.status).toBe(202);
  });

  it("500 with a human message when the queue fails without corrupting the shared draft", async () => {
    const input = { text: `${QUESTION} Сбой очереди.`, jurisdiction: J, domain: D };
    const res = await handleQuery(post("/api/query", input), {
      ...deps,
      enqueue: async () => {
        throw new Error("secret internals");
      },
    });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
    const status = await (await handleGetQueryStatus(queryIdFor(input), deps)).json();
    expect(status).toMatchObject({ status: "queued", stage: "queued" });
  });
});

describe("daily cap on detailed reports", () => {
  beforeEach(() => {
    resetLimits();
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "0");
    vi.stubEnv("RATE_LIMIT_REPORTS_PER_DAY", "1");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetLimits();
  });
  const input = (text: string) => ({ text: `${QUESTION} Лимит: ${text}.`, jurisdiction: J, domain: D });
  const ask = (text: string) => handleQuery(post("/api/query", input(text)), deps);
  const setStatus = (text: string, status: "verified" | "flagged" | "failed") =>
    seed.db.update(schema.reports).set({ status }).where(eq(schema.reports.queryId, queryIdFor(input(text))));
  const noPipeline = async () => {
    throw new Error("no pipeline in this test");
  };
  const stats = (texts: string[], args: object = {}) =>
    handleMcp(
      new Request("http://t/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(
          texts.map((t, id) => {
            const { text: query, ...rest } = input(t);
            return { jsonrpc: "2.0", id, method: "tools/call", params: { name: "practice_stats", arguments: { query, ...rest, ...args } } };
          }),
        ),
      }),
      { ...deps, answer: noPipeline },
    );

  it("429 for a new report; existing ones are free, a failed one is a new paid run", async () => {
    expect((await ask("первый")).status).toBe(202);
    const refused = await ask("второй");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(3600);
    expect((await refused.json()).message).toMatch(/подробных справок.*Быстрый чат/);
    expect(await seed.db.select().from(schema.queries).where(eq(schema.queries.id, queryIdFor(input("второй"))))).toHaveLength(0);

    expect((await ask("первый")).status).toBe(202); // still a draft
    for (const status of ["verified", "flagged"] as const) {
      await setStatus("первый", status);
      expect((await ask("первый")).status).toBe(202);
    }
    await setStatus("первый", "failed");
    expect((await ask("первый")).status).toBe(429);
    vi.stubEnv("RATE_LIMIT_REPORTS_PER_DAY", "2");
    expect((await ask("первый")).status).toBe(202);
    expect((await ask("второй")).status).toBe(429);
  });

  it("simultaneous new requests do not exceed the cap", async () => {
    vi.stubEnv("RATE_LIMIT_REPORTS_PER_DAY", "2");
    const statuses = (await Promise.all(["а", "б", "в", "г"].map((t) => ask(`гонка ${t}`)))).map((r) => r.status);
    expect(statuses.sort()).toEqual([202, 202, 429, 429]);
  });

  it("an unknown domain does not use the cap up", async () => {
    expect((await handleQuery(post("/api/query", { ...input("x"), domain: "civil/none" }), deps)).status).toBe(400);
    expect((await ask("после ошибки")).status).toBe(202);
  });

  it("MCP shares the counter: calls of a batch count one by one, existing and invalid ones do not", async () => {
    expect((await stats(["mcp 1", "mcp 2"])).status).toBe(429);
    expect((await stats(["mcp 1"], { domain: "civil/none" })).status).toBe(200);
    expect((await stats(["mcp 1"], { period_from: "вчера" })).status).toBe(200);
    expect((await stats(["mcp 1"])).status).toBe(200);
    expect((await ask("после mcp")).status).toBe(429);
    await setStatus("mcp 1", "verified");
    expect((await stats(["mcp 1"])).status).toBe(200);
    expect((await stats(["mcp 2"])).status).toBe(429);
  });
});

describe("drafts left by a restart", () => {
  const OLD = "2000-01-01T00:00:00.000Z";
  let n = 0;
  /** A draft as the stopped process left it. */
  const draft = async (progress: object) => {
    const input = { text: `${QUESTION} Перезапуск ${++n}.`, jurisdiction: J, domain: D };
    const { query_id } = await (await handleQuery(post("/api/query", input), deps)).json();
    await seed.db.update(schema.reports).set({ verification: { progress } }).where(eq(schema.reports.queryId, query_id));
    return { id: query_id as string, input };
  };
  const poll = async (id: string, d: McpDeps) => (await handleGetQueryStatus(id, d)).json();
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    resetLimits();
    vi.mocked(answerOnce).mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetLimits();
  });

  it("resumes an expired lease and an old unclaimed draft, leaves the live ones alone", async () => {
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 60_000).toISOString();
    const cases: [object, number][] = [
      [{ stage: "filter", owner: "dead", lease_until: OLD, updated_at: OLD }, 1],
      [{ stage: "queued", updated_at: OLD }, 1],
      [{ stage: "filter", owner: "alive", lease_until: later, updated_at: OLD }, 0],
      [{ stage: "queued", updated_at: now }, 0],
    ];
    for (const [progress, times] of cases) {
      const { id } = await draft(progress);
      const enqueue = vi.fn(async () => null);
      expect((await poll(id, { ...deps, enqueue })).report_status).toBe("draft");
      expect(enqueue).toHaveBeenCalledTimes(times);
    }
  });

  it("a failed resume does not break the status; a repeated POST queues the draft once", async () => {
    const { id, input } = await draft({ stage: "filter", owner: "dead", lease_until: OLD });
    const broken = async () => {
      throw new Error("queue is down");
    };
    expect(await poll(id, { ...deps, enqueue: broken })).toMatchObject({ status: "processing", stage: "filter" });
    expect(console.error).toHaveBeenCalledTimes(1);
    const enqueue = vi.fn(async () => null);
    expect((await handleQuery(post("/api/query", input), { ...deps, enqueue })).status).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("frequent polls start one local run; without a model, or with a real queue, none", async () => {
    const { id } = await draft({ stage: "filter", owner: "dead", lease_until: OLD });
    const real = { db: seed.db } as McpDeps;
    vi.stubEnv("DATABASE_URL", "pglite://memory");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    await poll(id, real);
    vi.stubEnv("OPENROUTER_API_KEY", "test");
    vi.stubEnv("DATABASE_URL", "postgres://nowhere.invalid/x");
    await poll(id, real);
    await tick();
    expect(answerOnce).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();

    vi.stubEnv("DATABASE_URL", "pglite://memory");
    let finish = () => {};
    vi.mocked(answerOnce).mockImplementation(() => new Promise((resolve) => (finish = () => resolve({ reportId: id, reused: false }))));
    await Promise.all([poll(id, real), poll(id, real), poll(id, real)]);
    await tick();
    await poll(id, real);
    await tick();
    expect(answerOnce).toHaveBeenCalledTimes(1);

    finish();
    await tick();
    vi.mocked(answerOnce).mockRejectedValue(new ReportBusyError(id));
    await enqueueReportAnswer(id); // finished, so it may be queued again; losing the lease is not an error
    await tick();
    await tick();
    expect(answerOnce).toHaveBeenCalledTimes(2);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe("GET /api/reports/:id", () => {
  it("returns the saved report, 404 for unknown / malformed ids, MD export", async () => {
    const created = await runQuery({ text: QUESTION, jurisdiction: J, domain: D }, "api", deps);
    const res = await handleGetReport(created.report_id, deps);
    expect(res.status).toBe(200);
    expect((await res.json()).report).toEqual(created.report);
    expect((await handleGetReport(crypto.randomUUID(), deps)).status).toBe(404);
    expect((await handleGetReport("not-a-uuid", deps)).status).toBe(404);

    const md = await handleExportReport(created.report_id, deps);
    expect(md.headers.get("content-type")).toContain("text/markdown");
    const text = await md.text();
    expect(text).toContain(`# Справка: ${QUESTION}`);
    expect(text).toContain("## Ограничения");
    expect(text).toContain("## Правовое заключение (мнение модели)");
    expect(text).toContain(OPINION_DISCLAIMER);
    expect((await handleExportReport(crypto.randomUUID(), deps)).status).toBe(404);
  });
});

describe("review queue", () => {
  const enqueue = async (key: string, reason = "outcome_disagreement") => {
    const [r] = await seed.db
      .insert(schema.reviewQueue)
      .values({
        jurisdiction: J, domain: D, cardId: seed.cards[key]!, reason,
        payload: { votes: [{ model: "m1", outcome: "denied", confidence: 0.9 }, { model: "m2", outcome: "granted", confidence: 0.8 }], provisionalOutcome: "denied" },
      })
      .returning();
    return r!.id;
  };

  it("lists disputed cards with votes and choices", async () => {
    const id = await enqueue("g7");
    const items = await listReviewItems({ db: seed.db });
    const it = items.find((x) => x.id === id)!;
    expect(it.votes.map((v) => v.model)).toEqual(["m1", "m2"]);
    expect(it.provisional_outcome).toBe("denied");
    expect(it.outcomes.length).toBeGreaterThan(1);
    expect(it.decision.court).toBe("Суд g7");
    await seed.db.update(schema.reviewQueue).set({ status: "dismissed" }).where(eq(schema.reviewQueue.id, id));
  });

  it("confirm -> human_verified, queue resolved, group final outcome recomputed; invalid input rejected", async () => {
    const id = await enqueue("g7");
    await expect(resolveReviewItem({ itemId: id, decision: { action: "confirm", outcome: "nonsense" } }, { db: seed.db })).rejects.toMatchObject({ code: "invalid_outcome" });
    const res = await resolveReviewItem({ itemId: id, decision: { action: "confirm", outcome: "granted" }, reviewer: "юрист" }, { db: seed.db });
    expect(res).toMatchObject({ labelStatus: "human_verified", finalOutcome: "granted" });
    const [card] = await seed.db.select().from(schema.caseCards).where(eq(schema.caseCards.id, seed.cards.g7!));
    expect(card).toMatchObject({ labelStatus: "human_verified", outcome: "granted", finalOutcome: "granted" });
    expect(card!.data.outcome).toBe("granted");
    const [item] = await seed.db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.id, id));
    expect(item).toMatchObject({ status: "resolved", assignee: "юрист" });
    expect(item!.resolution).toMatchObject({ outcome: "granted", previous_outcome: "denied" });
    await expect(resolveReviewItem({ itemId: id, decision: { action: "confirm", outcome: "granted" } }, { db: seed.db })).rejects.toBeInstanceOf(ReviewError);
    await expect(resolveReviewItem({ itemId: crypto.randomUUID(), decision: { action: "reject" } }, { db: seed.db })).rejects.toMatchObject({ code: "not_found" });
  });

  it("reject -> rejected + dismissed", async () => {
    const id = await enqueue("g9", "outcome_low_confidence");
    await resolveReviewItem({ itemId: id, decision: { action: "reject" } }, { db: seed.db });
    const [card] = await seed.db.select().from(schema.caseCards).where(eq(schema.caseCards.id, seed.cards.g9!));
    expect(card!.labelStatus).toBe("rejected");
    const [item] = await seed.db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.id, id));
    expect(item!.status).toBe("dismissed");
  });
});

describe("MCP over Streamable HTTP", () => {
  let n = 0;
  const rpc = async (method: string, params?: unknown) => {
    const res = await handleMcp(
      new Request("http://t/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
      }),
      deps,
    );
    expect(res.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (await res.json()) as { result: Record<string, any>; error?: unknown };
  };

  it("tools/list exposes the three tools with zod-derived schemas", async () => {
    const { result } = await rpc("tools/list");
    expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual(["get_case", "practice_stats", "search_cases"]);
    const stats = result.tools.find((t: { name: string }) => t.name === "practice_stats");
    expect(stats.inputSchema.required).toEqual(expect.arrayContaining(["query", "jurisdiction", "domain"]));
  });

  it("practice_stats returns a Report", async () => {
    const { result } = await rpc("tools/call", { name: "practice_stats", arguments: { query: QUESTION, jurisdiction: J, domain: D } });
    expect(result.isError).toBeFalsy();
    const parsed = Report.parse(JSON.parse(result.content[0].text));
    expect(parsed.opinion).toMatchObject({ model: expect.any(String), disclaimer: OPINION_DISCLAIMER });
    expect(parsed.opinion!.text.length).toBeGreaterThan(0);
  });

  it("get_case returns card and text; unknown case is a tool error; bad input is rejected", async () => {
    const ok = await rpc("tools/call", { name: "get_case", arguments: { case_id: seed.decisions.g2 } });
    const body = JSON.parse(ok.result.content[0].text);
    expect(body).toMatchObject({ case_id: seed.decisions.g2, court: "Суд g2" });
    expect(body.card.factors[0].quote).toBe(seed.quote.text);
    expect(body.text).toContain(seed.quote.text);

    const missing = await rpc("tools/call", { name: "get_case", arguments: { case_id: crypto.randomUUID() } });
    expect(missing.result.isError).toBe(true);

    const bad = await rpc("tools/call", { name: "get_case", arguments: { case_id: "nope" } });
    expect(bad.result?.isError === true || bad.error !== undefined).toBe(true);
  });

  it("search_cases finds ingested decisions within jurisdiction + domain", async () => {
    await upsertDecision(
      { externalId: "mcp-1", court: "Суд Поиска", instance: "first", decisionDate: "2023-03-01", caseNumber: "2-777/2023", text: "Уникальноеслово сервитут для проезда к дому.", jurisdiction: J, domain: D } as never,
      { db: seed.db as never, registry: getRegistry() },
    );
    const { result } = await rpc("tools/call", { name: "search_cases", arguments: { query: "уникальноеслово", jurisdiction: J, domain: D, limit: 5 } });
    const hits = JSON.parse(result.content[0].text);
    expect(hits[0]).toMatchObject({ court: "Суд Поиска", case_number: "2-777/2023" });
    expect(hits[0].score).toBeTypeOf("number");
  });
});
