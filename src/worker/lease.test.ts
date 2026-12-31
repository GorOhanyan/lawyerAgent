/** report.answer across worker restarts: the draft's lease never turns into a forever-draft. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { claimReport, ensureDraftReport } from "@/core/synthesis/progress";
import { getRegistry } from "@/plugins/registry";
import { startWorker, type WorkerBoss } from "./bootstrap";
import { createHandlers, queueOptions, registerJobs } from "./jobs";
import { answerOnce, type AnswerOnceDeps } from "./tasks";

const registry = getRegistry();
const J = "ru";
const D = "civil/housing";

let db: AnyDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await syncPlugins(db as never, registry);
});
afterAll(() => close());

const mkQuery = async () =>
  (await db.insert(schema.queries).values({ jurisdiction: J, domain: D, text: "вопрос про выселение", filters: {} }).returning())[0]!.id;
const report = async (queryId: string) => (await db.select().from(schema.reports).where(eq(schema.reports.queryId, queryId)))[0]!;
const progressOf = async (queryId: string) => (await report(queryId)).verification!.progress as { owner?: string; lease_until?: string };

/** What answerQuery does at the end: the draft is completed only by the current owner. */
const finish: NonNullable<AnswerOnceDeps["answer"]> = async (queryId, deps) => {
  const [saved] = await db
    .update(schema.reports)
    .set({ status: "verified", text: "готово" })
    .where(
      and(
        eq(schema.reports.queryId, queryId),
        eq(schema.reports.status, "draft"),
        sql`${schema.reports.verification} #>> '{progress,owner}' = ${deps.reportOwner}`,
      ),
    )
    .returning({ id: schema.reports.id });
  if (!saved) throw new Error("lost its execution owner");
  return { reportId: saved.id };
};

/** A pipeline that never ends: the process that runs it is about to be restarted. */
const hang = () => {
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const answer: NonNullable<AnswerOnceDeps["answer"]> = () => {
    started();
    return new Promise<never>(() => {});
  };
  return { running, answer };
};

const expire = (queryId: string) =>
  db
    .update(schema.reports)
    .set({ verification: sql`jsonb_set(${schema.reports.verification}, '{progress,lease_until}', '"2000-01-01T00:00:00.000Z"')` })
    .where(eq(schema.reports.queryId, queryId));

const fakeBoss = (): WorkerBoss => ({
  on: () => {},
  start: async () => {},
  stop: async () => {},
  createQueue: async () => {},
  work: async () => {},
});

describe("report.answer and restarts", () => {
  it("a draft leased by someone else fails the job (retried), it is not a success", async () => {
    const queryId = await mkQuery();
    const draft = await ensureDraftReport(queryId, { db: db as never });
    await claimReport(draft.reportId, { db: db as never }); // the owner died without releasing
    const h = createHandlers({ db, registry, answer: finish });
    await expect(h["report.answer"]({ queryId })).rejects.toThrow(/leased/);
    expect((await report(queryId)).status).toBe("draft");

    await expire(queryId); // the lease runs out: the retried job takes the draft over
    await h["report.answer"]({ queryId });
    expect(await report(queryId)).toMatchObject({ status: "verified", text: "готово" });
  });

  it("a graceful stop in the middle of work releases the lease; the next worker finishes the report", async () => {
    const queryId = await mkQuery();
    const first = hang();
    const worker = await startWorker({ db: db as never, registry, createBoss: fakeBoss, close: async () => {}, log: () => {} });
    void createHandlers({ db, registry, answer: first.answer })["report.answer"]({ queryId });
    await first.running;
    await worker.stop();
    expect((await progressOf(queryId)).owner).toBeUndefined();

    await createHandlers({ db, registry, answer: finish })["report.answer"]({ queryId });
    expect((await report(queryId)).status).toBe("verified");
  });

  it("the lease is short and renewed while the pipeline runs, so a killed worker frees it soon", async () => {
    const queryId = await mkQuery();
    let done!: () => void;
    const gate = new Promise<void>((r) => (done = r));
    const job = answerOnce(queryId, {
      db: db as never,
      heartbeatMs: 10,
      answer: async (id, deps) => {
        await gate;
        return finish(id, deps);
      },
    });
    await vi.waitFor(async () => expect((await progressOf(queryId)).lease_until).toBeDefined(), { timeout: 5000 });
    const taken = (await progressOf(queryId)).lease_until!;
    expect(Date.parse(taken) - Date.now()).toBeLessThanOrEqual(2 * 60 * 1000);
    await vi.waitFor(async () => expect((await progressOf(queryId)).lease_until! > taken).toBe(true), { timeout: 5000 });
    done();
    await job;
    expect((await report(queryId)).status).toBe("verified");
  });

  it("a pipeline that keeps failing is run twice, not once per queue retry", async () => {
    const queryId = await mkQuery();
    const answer = vi.fn(async (): Promise<{ reportId: string }> => {
      throw new Error("boom");
    });
    const h = createHandlers({ db, registry, answer });
    await expect(h["report.answer"]({ queryId })).rejects.toThrow("boom");
    await expect(h["report.answer"]({ queryId })).resolves.toMatchObject({ failed: true });
    expect(answer).toHaveBeenCalledTimes(2);
    expect((await report(queryId)).status).toBe("failed");
  });

  it("the queue retries outlast the longest lease (15 min), also for an already existing queue", async () => {
    const q = queueOptions["report.answer"]!;
    let minSeconds = 0; // pg-boss backoff with jitter waits at least half of the exponential delay
    for (let i = 0; i < q.retryLimit!; i++) minSeconds += Math.min(q.retryDelayMax ?? Infinity, q.retryDelay! * 2 ** i) / 2;
    expect(minSeconds).toBeGreaterThan(15 * 60);

    const updated: [string, object][] = [];
    await registerJobs({ createQueue: async () => {}, work: async () => {}, updateQueue: async (n, o) => void updated.push([n, o]) });
    const options = updated.find(([n]) => n === "report.answer")![1];
    expect(options).toMatchObject({ retryLimit: q.retryLimit });
    expect(options).not.toHaveProperty("policy"); // pg-boss refuses to change it
  });
});
