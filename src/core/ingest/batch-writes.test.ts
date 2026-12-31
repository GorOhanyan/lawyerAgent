/** Imports write in batches: the number of statements must not grow with the number of rows. */
import { count, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { schema } from "@/core/db";
import { EMBEDDING_DIM } from "@/core/db/columns";
import { syncPlugins } from "@/core/db/sync-plugins";
import { createMigratedPglite } from "@/core/db/test-db";
import { embedChunks, type Embedder, type RetrievalDb } from "@/core/retrieval";
import { getRegistry, type JurisdictionPlugin, type RawProvisionRevision } from "@/plugins/registry";
import { main as embedProvisions } from "../../../scripts/embed-provisions";
import { main as markProceedings } from "../../../scripts/mark-proceedings";
import { ingestLegislation, type LegislationDb } from "./legislation";
import { testRegistry } from "./legislation/testing";
import { linkInstances, upsertDecision, type AnyDb } from "./practice";
import { chunkText } from "./practice/chunk";

vi.mock("./practice/chunk", { spy: true });
vi.mock("@/core/env", () => ({ loadEnv: vi.fn() })); // the scripts must not see the developer's .env

const J = "ru";
const registry = getRegistry();
const { acts, cardProvisions, caseCards, chunks, decisions, provisions } = schema;

let client: Awaited<ReturnType<typeof createMigratedPglite>>;
let db: AnyDb;
let log: string[] = [];
const statements = (start: string) => log.filter((q) => q.startsWith(start)).length;

/** The vector tells which text it was made from. */
const vectorOf = (text: string) => {
  const v = new Array<number>(EMBEDDING_DIM).fill(0);
  v[0] = 1;
  v[1] = Number(/\d+/.exec(text)?.[0] ?? 0);
  return v;
};
const embedder: Embedder = { model: "fake", dim: EMBEDDING_DIM, embed: async (texts) => texts.map(vectorOf) };

const up = (n: string, text: string, extra: object = {}) =>
  upsertDecision(
    { externalId: text, court: "Районный суд", instance: "first", decisionDate: "2023-03-01", caseNumber: n, text, ...extra, jurisdiction: J, domain: "civil/land" },
    { db, registry },
  );

beforeAll(async () => {
  client = await createMigratedPglite();
  db = drizzle(client, { schema, logger: { logQuery: (q) => void log.push(q.trim()) } }) as unknown as AnyDb;
  await syncPlugins(db as never, registry);
});
afterAll(() => client.close());
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await db.delete(decisions);
  await db.delete(acts);
  log = [];
});

describe("legislation", () => {
  const ARTICLES = 1200;
  let snapshot: RawProvisionRevision[] = [];
  const plugin: JurisdictionPlugin = {
    ...registry.jurisdiction(J),
    legislation: [{
      id: "mem",
      name: "memory",
      async *fetchActs() { yield { externalId: "big", kind: "law", title: "Закон" }; },
      async *fetchRevisions() { yield* snapshot; },
    }],
  };
  const ingest = () => ingestLegislation({ jurisdiction: J }, { db: db as unknown as LegislationDb, registry: testRegistry(J, plugin) });
  const article = (n: number, text: string, validFrom: string, validTo?: string | null): RawProvisionRevision =>
    ({ path: `art:${n}`, label: `ст. ${n}`, text, validFrom, validTo });

  it("inserts an act with many provisions in a few statements", async () => {
    snapshot = Array.from({ length: ARTICLES }, (_, i) => article(i, `Текст ${i}`, "2020-01-01"));
    expect(await ingest()).toMatchObject({ provisions: ARTICLES, revisions: ARTICLES, errors: [] });
    expect(statements('insert into "provisions"')).toBe(3);
    expect(statements("analyze")).toBe(2); // acts, provisions
    log = [];
    await ingest();
    expect(statements("analyze")).toBe(0); // nothing changed
    const rows = await db.select().from(provisions);
    expect(new Map(rows.map((r) => [r.path, r.text]))).toEqual(new Map(snapshot.map((r) => [r.path, r.text])));
  });

  it("closes, opens and removes revisions of different provisions in one import", async () => {
    snapshot = [article(1, "старый", "2020-01-01"), article(2, "название", "2022-01-01"), article(3, "прежний", "2020-01-01")];
    await ingest();
    const [removed] = await db.select().from(provisions).where(eq(provisions.path, "art:2"));
    const { id: decisionId } = await up("2-1/2023", "решение");
    const [card] = await db.insert(caseCards).values({ decisionId, jurisdiction: J, domain: "civil/land", data: {} }).returning();
    await db.insert(cardProvisions).values({ cardId: card!.id, jurisdiction: J, rawRef: "ст. 2", provisionId: removed!.id });

    // the revision that replaces the removed one is itself new
    snapshot = [article(1, "новый", "2021-01-01"), article(2, "текст", "2020-01-01", null), article(3, "иной", "2021-01-01")];
    log = [];
    const stats = await ingest();
    expect(stats.errors).toEqual([]);
    expect(stats.changes).toMatchObject([{ newRevisions: 3, datesChanged: 2, removed: 1 }]);
    expect(statements('insert into "provisions"')).toBe(1);
    const rows = await db.select().from(provisions).orderBy(provisions.path, provisions.validFrom);
    expect(rows.map((r) => [r.path, r.text, r.validFrom, r.validTo])).toEqual([
      ["art:1", "старый", "2020-01-01", "2021-01-01"],
      ["art:1", "новый", "2021-01-01", null],
      ["art:2", "текст", "2020-01-01", null],
      ["art:3", "прежний", "2020-01-01", "2021-01-01"],
      ["art:3", "иной", "2021-01-01", null],
    ]);
    expect((await db.select().from(cardProvisions))[0]!.provisionId).toBe(rows[2]!.id);
  });

  it("provisions:embed writes one update per batch and only missing vectors", async () => {
    snapshot = Array.from({ length: 10 }, (_, i) => article(i, `Текст ${i}`, "2020-01-01"));
    await ingest();
    const kept = vectorOf("77");
    await db.update(provisions).set({ embedding: kept }).where(eq(provisions.path, "art:0"));
    log = [];
    await embedProvisions(["--batch", "5"], { db: db as never, embedder });
    expect(statements('update "provisions"')).toBe(2);
    for (const r of await db.select().from(provisions)) expect(r.embedding).toEqual(r.path === "art:0" ? kept : vectorOf(r.label));
  });
});

describe("practice", () => {
  it("does not chunk a text that is already stored", async () => {
    vi.mocked(chunkText).mockClear();
    const first = await up("2-1/2023", "Один и тот же текст.");
    expect(chunkText).toHaveBeenCalledTimes(1);
    expect(await up("2-1/2023", "Один и тот  же текст. ")).toEqual({ id: first.id, duplicate: true });
    expect(chunkText).toHaveBeenCalledTimes(1);
  });

  it("embedChunks writes one update per batch, each vector to its own chunk", async () => {
    for (let i = 1; i <= 10; i++) await up(`2-${i}/2023`, `Текст ${i}`);
    log = [];
    expect(await embedChunks({ batchSize: 5 }, { db: db as unknown as RetrievalDb, embedder })).toEqual({ embedded: 10 });
    expect(statements('update "chunks"')).toBe(2);
    for (const c of await db.select().from(chunks)) expect(c.embedding).toEqual(vectorOf(c.text));
    expect(await db.select({ n: count() }).from(chunks).where(isNull(chunks.embedding))).toEqual([{ n: 0 }]);
  });

  it("linkInstances moves all groups together, cards included", async () => {
    const pairs: [string, string][] = [];
    for (let i = 1; i <= 5; i++) {
      const first = await up(`А40-${i}/2023`, `первая ${i}`);
      const appeal = await up(`А40-${i}/2023`, `апелляция ${i}`, { instance: "appeal", decisionDate: "2023-06-01" });
      await db.insert(caseCards).values({ decisionId: appeal.id, caseGroupId: appeal.id, jurisdiction: J, domain: "civil/land", data: {} });
      pairs.push([first.id, appeal.id]);
    }
    log = [];
    expect(await linkInstances({ jurisdiction: J }, { db, registry })).toEqual({ groups: 5 });
    expect(statements("update decisions")).toBe(1);
    expect(statements("update case_cards")).toBe(1);
    const groupOf = new Map((await db.select().from(decisions)).map((d) => [d.id, d.caseGroupId]));
    const cardGroupOf = new Map((await db.select().from(caseCards)).map((c) => [c.decisionId, c.caseGroupId]));
    for (const [first, appeal] of pairs) expect([groupOf.get(first), groupOf.get(appeal), cardGroupOf.get(appeal)]).toEqual([first, first, first]);
  });

  it("proceedings:mark pages through the decisions and writes one update per page", async () => {
    const { id: civil } = await up("2-1/2023", "гражданское", { metadata: { title: "Решение", keep: 1 } });
    const { id: truncated } = await up("1-10/2026", "обрезанный номер", { metadata: { title: "Решение № 2-1-10/2026 ~ М-1/2026" } });
    const { id: criminal } = await up("1-45/2025", "уголовное", { metadata: { category: "Уголовное" } });
    await db.execute(sql`insert into decisions (jurisdiction, domain, court, instance, decision_date, case_number, text, content_hash, fts_config)
      select 'ru', 'civil/land', 'Суд', 'first', '2023-01-01', '2-5/2023', 'т', 'h' || n, 'russian' from generate_series(1, 1500) n`);
    const metadata = async () => new Map((await db.select({ id: decisions.id, m: decisions.metadata }).from(decisions)).map((d) => [d.id, d.m]));
    const before = await metadata();

    log = [];
    await markProceedings(["--dry"], { db: db as never });
    expect(statements("update")).toBe(0);
    expect(await metadata()).toEqual(before);

    log = [];
    await markProceedings([], { db: db as never });
    expect(statements("select")).toBe(2);
    expect(statements("update")).toBe(2);
    const after = await metadata();
    expect([...after.values()].filter((m) => m.proceeding === "civil")).toHaveLength(1502);
    expect(after.get(civil)).toEqual({ title: "Решение", keep: 1, proceeding: "civil" });
    expect(after.get(truncated)).toMatchObject({ proceeding: "civil", caseNumberFull: "2-1-10/2026" });
    expect(after.get(criminal)).toEqual({ category: "Уголовное", proceeding: "criminal" });

    log = [];
    await markProceedings([], { db: db as never });
    expect(statements("update")).toBe(0);
  });
});
