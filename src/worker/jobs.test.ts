import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, isNull } from "drizzle-orm";
import { schema } from "@/core/db";
import { EMBEDDING_DIM } from "@/core/db/columns";
import type { Embedder } from "@/core/retrieval";
import { createTestDb } from "@/core/ingest/practice/testing";
import type { AnyDb } from "@/core/ingest/practice/store";
import { MockProvider, createTestClient, testModels } from "@/core/llm/testing";
import { getRegistry } from "@/plugins/registry";
import { runIngestCli } from "../../scripts/ingest";
import { createHandlers, jobNames, queueOptions, registerJobs, type BossRegistrar } from "./jobs";
import { payloadKey } from "./tasks";

const registry = getRegistry();
const J = "ru";
const D = "civil/housing";
const [m1, m2, m3] = testModels.council as [string, string, string];

class FakeEmbedder implements Embedder {
  readonly model = "fake";
  readonly dim = EMBEDDING_DIM;
  embedded = 0;
  async embed(texts: string[]) {
    this.embedded += texts.length;
    return texts.map(() => new Array<number>(EMBEDDING_DIM).fill(0.1));
  }
}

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
const vote = { outcome: "granted", confidence: 0.9 };
const mkLlm = () => {
  const provider = new MockProvider({ [testModels.extract]: extractReply as never, [m1]: vote as never, [m2]: vote as never, [m3]: vote as never });
  return { provider, llm: createTestClient(provider).llm };
};

const BODY = "Суд, исследовав материалы дела, установил, что ответчик добровольно выехал из жилого помещения на другое место жительства. ".repeat(20);
const doc = (title: string) => [title, "Московский городской суд", BODY, "Документ предоставлен КонсультантПлюс"].join("\n\n");

describe("registerJobs", () => {
  it("creates every queue with its options and subscribes a handler", async () => {
    const created: [string, unknown][] = [];
    const worked: string[] = [];
    const boss: BossRegistrar = {
      createQueue: async (n, o) => void created.push([n, o]),
      work: async (n) => void worked.push(n),
    };
    const names = await registerJobs(boss);
    expect(names).toEqual(jobNames);
    for (const n of ["ingest.practice", "ingest.legislation", "embed.backfill", "extract.cards"]) {
      expect(worked).toContain(n);
      expect(created.find(([q]) => q === n)![1]).toMatchObject({ policy: "exclusive", retryBackoff: true });
    }
    expect(created.map(([n]) => n)).toEqual(jobNames);
    expect(queueOptions["extract.cards"]!.retryLimit).toBeGreaterThan(0);
  });

  it("dispatches payloads to the handler of the queue", async () => {
    const seen: unknown[] = [];
    const work: Record<string, (jobs: { data: unknown }[]) => Promise<unknown>> = {};
    const boss: BossRegistrar = {
      createQueue: async () => {},
      work: (async (n: string, h: never) => void (work[n] = h)) as never,
    };
    const h = createHandlers();
    await registerJobs(boss, { ...h, "embed.backfill": async (d) => void seen.push(d) });
    await work["embed.backfill"]!([{ data: { limit: 3 } }, { data: { domain: D } }]);
    expect(seen).toEqual([{ limit: 3 }, { domain: D }]);
  });

  it("payloadKey ignores key order", () => {
    expect(payloadKey("x", { a: 1, b: { d: 1, c: 2 } })).toBe(payloadKey("x", { b: { c: 2, d: 1 }, a: 1 }));
    expect(payloadKey("x", { a: 1 })).not.toBe(payloadKey("x", { a: 2 }));
  });
});

describe("handlers and CLI on PGlite", () => {
  let db: AnyDb;
  let close: () => Promise<void>;
  let dir: string;
  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    dir = await mkdtemp(join(tmpdir(), "jobs-"));
    await writeFile(join(dir, "a.txt"), doc("Решение Люберецкого городского суда от 10.01.2023 N 2-777/2022"));
    await writeFile(join(dir, "b.txt"), doc("Решение Тверского районного суда от 11.02.2023 N 2-888/2022"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await close();
  });
  const total = async (t: typeof schema.decisions | typeof schema.caseCards) => (await db.select({ n: count() }).from(t))[0]!.n;

  it("pnpm ingest --embed --extract runs end to end and is idempotent", async () => {
    const embedder = new FakeEmbedder();
    const { llm, provider } = mkLlm();
    const argv = ["--j", J, "--d", D, "--source", "consultant", "--dir", dir, "--embed", "--extract"];
    const first = await runIngestCli(argv, { db, registry, embedder, llm, log: () => {} });
    expect(first.ingest).toMatchObject({ inserted: 2 });
    expect(first.embed).toMatchObject({ embedded: embedder.embedded });
    expect(embedder.embedded).toBeGreaterThan(1);
    expect(first.extract).toMatchObject({ attempted: 2, extracted: 2, errors: [] });
    expect(await total(schema.decisions)).toBe(2);
    expect(await total(schema.caseCards)).toBe(2);
    const cards = await db.select().from(schema.caseCards);
    expect(cards.every((c) => c.outcome === "granted")).toBe(true);

    const calls = provider.requests.length;
    const embeddedBefore = embedder.embedded;
    const second = await runIngestCli(argv, { db, registry, embedder, llm, log: () => {} });
    expect(second.ingest).toMatchObject({ inserted: 0, duplicates: 2 });
    expect(second.embed).toMatchObject({ embedded: 0 });
    expect(second.extract).toMatchObject({ attempted: 0, extracted: 0 });
    expect(embedder.embedded).toBe(embeddedBefore);
    expect(provider.requests.length).toBe(calls);
    expect(await total(schema.decisions)).toBe(2);
    expect(await total(schema.caseCards)).toBe(2);
  });

  it("job handlers: re-sending the same payload creates no duplicates", async () => {
    const embedder = new FakeEmbedder();
    const { llm } = mkLlm();
    const h = createHandlers({ db, registry, embedder, llm });
    const ingest = { jurisdiction: J, domain: D, sourceId: "consultant", dir };
    await h["ingest.practice"](ingest);
    await h["ingest.practice"](ingest);
    expect(await total(schema.decisions)).toBe(2);
    await h["embed.backfill"]({ jurisdiction: J, domain: D });
    expect((await db.select({ n: count() }).from(schema.chunks).where(isNull(schema.chunks.embedding)))[0]!.n).toBe(0);
    const n = embedder.embedded;
    await h["embed.backfill"]({ jurisdiction: J, domain: D });
    expect(embedder.embedded).toBe(n);
    await h["extract.cards"]({ jurisdiction: J, domain: D, limit: 10 });
    await h["extract.cards"]({ jurisdiction: J, domain: D, limit: 10 });
    expect(await total(schema.caseCards)).toBe(2);
  });

  it("extract.cards: a failing decision does not block the others; total failure throws", async () => {
    const { llm } = createTestClient(
      new MockProvider({ [testModels.extract]: (() => { throw new Error("llm down"); }) as never }),
    );
    await db.delete(schema.caseCards);
    const { extractMissingCards } = await import("./tasks");
    await expect(extractMissingCards({ jurisdiction: J, domain: D }, { db: db as never, llm, registry })).rejects.toThrow(/all 2 attempts failed/);
  });
});
