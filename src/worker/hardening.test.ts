/** Rejected cards are end-states, report.answer is idempotent, worker bootstrap. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { count, eq } from "drizzle-orm";
import { resolveReviewItem } from "@/app/_lib/review";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { CARD_SCHEMA_VERSION, extractCard, labelOutcome, type ExtractDb } from "@/core/extract";
import { upsertDecision } from "@/core/ingest/practice";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { MockProvider, createTestClient, testModels } from "@/core/llm/testing";
import { getRegistry } from "@/plugins/registry";
import { startWorker, type WorkerBoss } from "./bootstrap";
import { createHandlers, enqueue, queueOptions, type JobName } from "./jobs";
import { extractMissingCards } from "./tasks";

const registry = getRegistry();
const J = "ru";
const D = "civil/housing";
const [m1, m2, m3] = testModels.council as [string, string, string];

let db: AnyDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await syncPlugins(db as never, registry);
});
afterAll(() => close());

const extractReply = {
  topics: [],
  summary: "Наймодатель просит признать ответчика утратившим право пользования. Суд иск удовлетворил.",
  claims: ["признать утратившим право пользования жилым помещением"],
  factors: [],
  provisions: [],
  overturned: null,
  defendant_type: "individual_owner",
  expert_examination: false,
  limitation_applied: null,
  penalty_reduced_art_333: null,
  moratorium_applied: null,
  minor_involved: false,
  claim_amount_rub: null,
  awarded_amount_rub: null,
};
const vote = (outcome: string) => ({ outcome, confidence: 0.9 });

describe("a card rejected in /review is never re-extracted or re-labeled", () => {
  it("full cycle: disputed -> reject -> extractCard / labelOutcome / extract.cards / label.outcome do nothing", async () => {
    const BODY = "Суд, исследовав материалы дела, установил: ответчик выехал из жилого помещения добровольно. ".repeat(10);
    const { id: decisionId } = await upsertDecision(
      { externalId: "m2", court: "Тверской районный суд", instance: "first", decisionDate: "2023-01-10", caseNumber: "2-9001/2022", text: BODY, jurisdiction: J, domain: D },
      { db, registry },
    );
    const provider = new MockProvider({
      [testModels.extract]: extractReply as never,
      [m1]: vote("granted") as never,
      [m2]: vote("granted") as never,
      [m3]: vote("denied") as never, // dissent -> disputed + review queue
    });
    const { llm } = createTestClient(provider);
    const deps = { db: db as unknown as ExtractDb, llm, registry };

    const first = await extractCard(decisionId, deps);
    expect(first.labelStatus).toBe("disputed");
    const [item] = await db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.cardId, first.cardId));
    await resolveReviewItem({ itemId: item!.id, decision: { action: "reject" } }, deps);
    const status = async () => (await db.select().from(schema.caseCards).where(eq(schema.caseCards.id, first.cardId)))[0]!;
    expect((await status()).labelStatus).toBe("rejected");

    const calls = provider.requests.length;
    const queueBefore = (await db.select({ n: count() }).from(schema.reviewQueue))[0]!.n;

    const again = await extractCard(decisionId, deps);
    expect(again).toMatchObject({ cardId: first.cardId, skipped: "rejected", labelStatus: "rejected", costUsd: null });
    expect(await labelOutcome(first.cardId, deps)).toMatchObject({ needsReview: false });
    expect(await extractMissingCards({ jurisdiction: J, domain: D }, deps)).toMatchObject({ attempted: 0, extracted: 0 });
    const h = createHandlers({ db, registry, llm });
    await h["extract.cards"]({ jurisdiction: J, domain: D });
    await h["extract.card"]({ decisionId });
    await h["label.outcome"]({ cardId: first.cardId });

    expect(provider.requests.length).toBe(calls); // no LLM call at all
    expect((await status()).labelStatus).toBe("rejected");
    expect((await db.select({ n: count() }).from(schema.reviewQueue))[0]!.n).toBe(queueBefore);
    expect((await db.select({ n: count() }).from(schema.caseCards).where(eq(schema.caseCards.decisionId, decisionId)))[0]!.n).toBe(1);
  });

  it("a rejected card of an older schema version also blocks the batch (no new card for that decision)", async () => {
    const { id } = await upsertDecision(
      { externalId: "m2b", court: "Суд", instance: "first", decisionDate: "2023-01-11", caseNumber: "2-9002/2022", text: "Определение о прекращении производства. ".repeat(5), jurisdiction: J, domain: D },
      { db, registry },
    );
    await db.insert(schema.caseCards).values({
      decisionId: id, jurisdiction: J, domain: D, data: {}, labelStatus: "rejected", schemaVersion: CARD_SCHEMA_VERSION + 1,
    });
    const { llm } = createTestClient(new MockProvider({}));
    expect(await extractMissingCards({ jurisdiction: J, domain: D }, { db: db as unknown as ExtractDb, llm, registry })).toMatchObject({ attempted: 0 });
  });
});

describe("report.answer is idempotent per query_id", () => {
  const mkQuery = async () =>
    (await db.insert(schema.queries).values({ jurisdiction: J, domain: D, text: "вопрос про выселение", filters: {} }).returning())[0]!.id;
  const answerStub = () =>
    vi.fn(async (queryId: string) => {
      const [r] = await db
        .insert(schema.reports)
        .values({ queryId, jurisdiction: J, domain: D, report: {}, text: "ok", status: "verified" })
        .returning({ id: schema.reports.id });
      return { reportId: r!.id };
    });

  it("a repeated job with the same queryId does not run the pipeline again", async () => {
    const queryId = await mkQuery();
    const answer = answerStub();
    const h = createHandlers({ db, registry, answer });
    const a = (await h["report.answer"]({ queryId })) as { reportId: string; reused: boolean };
    const b = (await h["report.answer"]({ queryId })) as { reportId: string; reused: boolean };
    expect(answer).toHaveBeenCalledTimes(1);
    expect(a.reused).toBe(false);
    expect(b).toEqual({ reportId: a.reportId, reused: true });
    expect((await db.select({ n: count() }).from(schema.reports).where(eq(schema.reports.queryId, queryId)))[0]!.n).toBe(1);
  });

  it("concurrent jobs have one pipeline owner; a foreign failure cannot overwrite the completed report", async () => {
    const queryId = await mkQuery();
    const answer = vi.fn(async (id: string) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const [r] = await db.insert(schema.reports).values({ queryId: id, jurisdiction: J, domain: D, report: {}, text: "ok", status: "verified" }).returning({ id: schema.reports.id });
      return { reportId: r!.id };
    });
    const h = createHandlers({ db, registry, answer });
    const results = await Promise.allSettled([h["report.answer"]({ queryId }), h["report.answer"]({ queryId })]);
    expect(answer).toHaveBeenCalledTimes(1);
    // the loser is not a success: its job is retried and then finds the finished report
    expect(results.filter((result) => result.status === "rejected")).toEqual([expect.objectContaining({ reason: expect.objectContaining({ name: "ReportBusyError" }) })]);
    const completed = results.flatMap((result) => (result.status === "fulfilled" ? [result.value as { reportId: string }] : []))[0]!;
    expect(await h["report.answer"]({ queryId })).toEqual({ reportId: completed.reportId, reused: true });
    expect((await db.select({ n: count() }).from(schema.reports).where(eq(schema.reports.queryId, queryId)))[0]!.n).toBe(1);

    const { markReportFailed } = await import("@/core/synthesis/progress");
    await markReportFailed(completed.reportId, { db: db as never });
    const [row] = await db.select({ status: schema.reports.status }).from(schema.reports).where(eq(schema.reports.id, completed.reportId));
    expect(row!.status).toBe("verified");
  });

  it("a failed report does not count: the job runs again; another query runs independently", async () => {
    const queryId = await mkQuery();
    await db.insert(schema.reports).values({ queryId, jurisdiction: J, domain: D, report: {}, status: "failed" });
    const answer = answerStub();
    const h = createHandlers({ db, registry, answer });
    await h["report.answer"]({ queryId });
    await h["report.answer"]({ queryId: await mkQuery() });
    expect(answer).toHaveBeenCalledTimes(2);
  });

  it("the queue is exclusive and enqueue derives a payload singletonKey (concurrent duplicates fold)", async () => {
    expect(queueOptions["report.answer"]).toMatchObject({ policy: "exclusive" });
    const sent: unknown[][] = [];
    const boss = { send: async (...a: unknown[]) => void sent.push(a) } as never;
    await enqueue(boss, "report.answer", { queryId: "q1" });
    await enqueue(boss, "report.answer", { queryId: "q1" });
    expect((sent[0]![2] as { singletonKey: string }).singletonKey).toBe((sent[1]![2] as { singletonKey: string }).singletonKey);
  });
});

describe("worker bootstrap", () => {
  const fakeBoss = () => {
    const calls: string[] = [];
    const queues: string[] = [];
    const boss: WorkerBoss & { calls: string[]; queues: string[]; errorHandler?: (e: Error) => void } = {
      calls,
      queues,
      on: (_e, l) => {
        calls.push("on:error");
        boss.errorHandler = l;
      },
      start: async () => void calls.push("start"),
      stop: async (o) => void calls.push(`stop:${o?.graceful}`),
      createQueue: async (n) => void queues.push(n),
      work: (async () => void calls.push("work")) as never,
    };
    return boss;
  };

  it("syncs plugins, starts pg-boss, registers every job queue; stop() is graceful and closes the pool", async () => {
    const boss = fakeBoss();
    const logs: string[] = [];
    const errors: unknown[][] = [];
    const closed = vi.fn(async () => {});
    const w = await startWorker({ db: db as never, registry, createBoss: () => boss, close: closed, log: (m) => logs.push(m), logError: (...a) => errors.push(a) });

    expect(boss.calls.slice(0, 2)).toEqual(["on:error", "start"]);
    const jobs: JobName[] = ["ingest.legislation", "ingest.practice", "embed.backfill", "extract.cards", "extract.card", "label.outcome", "report.answer"];
    expect(boss.queues).toEqual(jobs);
    expect(w.jobNames).toEqual(jobs);
    expect(boss.calls.filter((c) => c === "work")).toHaveLength(jobs.length);
    expect(logs.some((l) => l.startsWith("plugins:"))).toBe(true);
    expect((await db.select().from(schema.jurisdictions)).map((j) => j.code)).toContain(J); // syncPlugins ran

    boss.errorHandler!(new Error("db gone"));
    expect(errors[0]![0]).toBe("pg-boss error:");

    await w.stop();
    expect(boss.calls.at(-1)).toBe("stop:true");
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("fails fast (and never starts pg-boss) when plugin sync fails", async () => {
    const boss = fakeBoss();
    const broken = { ...registry, listJurisdictions: () => { throw new Error("bad plugin"); } } as never;
    await expect(startWorker({ db: db as never, registry: broken, createBoss: () => boss, log: () => {} })).rejects.toThrow("bad plugin");
    expect(boss.calls).toEqual([]);
  });
});
