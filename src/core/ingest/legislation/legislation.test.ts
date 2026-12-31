import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMBEDDING_DIM } from "@/core/db/columns";
import { acts, cardProvisions, caseCards, decisions, domains, provisions, sources } from "@/core/db/schema";
import type { JurisdictionPlugin, LegislationSource, RawAct, RawProvisionRevision } from "@/plugins/registry";
import { planRevisions, provisionContentHash, type StoredRevision } from "./diff";
import { ingestLegislation, resolveProvision } from "./index";
import { createTestDb, testRegistry } from "./testing";

const rev = (text: string, validFrom: string, extra: Partial<RawProvisionRevision> = {}): RawProvisionRevision => ({
  path: "art:1", label: "ст. 1", text, validFrom, ...extra,
});
const stored = (id: string, text: string, validFrom: string, validTo: string | null = null): StoredRevision => ({
  id, validFrom, validTo, contentHash: provisionContentHash(undefined, text),
});

describe("planRevisions", () => {
  it("opens a revision on a changed text and closes the previous one", () => {
    const plan = planRevisions([stored("a", "old", "2019-01-01")], [rev("new", "2021-01-01")]);
    expect(plan.inserts).toMatchObject([{ text: "new", validFrom: "2021-01-01", validTo: null }]);
    expect(plan.updates).toEqual([{ id: "a", set: { validTo: "2021-01-01" } }]);
  });
  it("leaves unchanged provisions alone (even with a later valid_from)", () => {
    const plan = planRevisions([stored("a", "same", "2019-01-01")], [rev("same", "2021-01-01"), rev("same ", "2019-01-01")]);
    expect(plan).toMatchObject({ inserts: [], updates: [], unchanged: 2 });
  });
  it("is idempotent for a multi-revision history", () => {
    const first = planRevisions([], [rev("v1", "2018-01-01"), rev("v2", "2019-01-01"), rev("v3", "2020-01-01")]);
    expect(first.inserts.map((i) => [i.validFrom, i.validTo])).toEqual([["2018-01-01", "2019-01-01"], ["2019-01-01", "2020-01-01"], ["2020-01-01", null]]);
    const again = planRevisions(
      first.inserts.map((i, n) => ({ id: String(n), validFrom: i.validFrom, validTo: i.validTo, contentHash: i.contentHash })),
      [rev("v1", "2018-01-01"), rev("v2", "2019-01-01"), rev("v3", "2020-01-01")],
    );
    expect(again).toMatchObject({ inserts: [], updates: [], unchanged: 3 });
  });
  it("back-fills an older revision ending where the next stored one starts", () => {
    const plan = planRevisions([stored("a", "v2", "2020-01-01")], [rev("v1", "2018-01-01")]);
    expect(plan.inserts).toMatchObject([{ validFrom: "2018-01-01", validTo: "2020-01-01" }]);
    expect(plan.updates).toEqual([]);
  });
  it("extends a stored revision back when the source has the same text from an earlier date", () => {
    const plan = planRevisions(
      [stored("a", "name only", "2022-01-01", "2024-01-01"), stored("b", "text", "2024-01-01", "2025-01-01")],
      [rev("first", "2022-01-01", { validTo: "2023-01-01" }), rev("text", "2023-01-01", { validTo: "2025-01-01" })],
    );
    expect(plan.updates).toMatchObject([{ id: "b", set: { validFrom: "2023-01-01" } }, { id: "a", set: { text: "first", validTo: "2023-01-01" } }]);
    expect(plan).toMatchObject({ inserts: [], removals: [] });
  });
  it("removes stored revisions that start where the source has one unchanged wording; a snapshot removes nothing", () => {
    const before = [stored("a", "name only", "2022-01-01", "2023-01-01"), stored("b", "text", "2023-01-01")];
    const plan = planRevisions(before, [rev("text", "2022-01-01", { validTo: null })]);
    expect(plan.removals).toEqual([{ id: "b", replacedBy: "2022-01-01" }]);
    expect(plan.updates).toMatchObject([{ id: "a", set: { text: "text", validTo: null } }]);
    expect(planRevisions(before, [rev("text", "2022-01-01")]).removals).toEqual([]);
  });
  it("applies an explicit valid_to (repeal) to the open revision", () => {
    const plan = planRevisions([stored("a", "t", "2019-01-01")], [rev("t", "2019-01-01", { validTo: "2022-01-01" })]);
    expect(plan.updates).toEqual([{ id: "a", set: { validTo: "2022-01-01" } }]);
  });
});

describe("ingestLegislation + resolveProvision (PGlite)", () => {
  // In-memory adapter: each "export" is a snapshot of the act at one edition date.
  let snapshot: RawProvisionRevision[] = [];
  const act: RawAct = { externalId: "t-1", kind: "law", title: "Тестовый закон", number: "1-ФЗ", adoptedAt: "2015-01-01" };
  const source: LegislationSource = {
    id: "mem", name: "memory",
    async *fetchActs() { yield act; },
    async *fetchRevisions() { yield* snapshot; },
  };
  const plugin: JurisdictionPlugin = {
    manifest: { code: "xx", name: "Test", language: "ru", ftsConfig: "russian", courts: [], caseNumber: { patterns: [], normalize: (s) => s, example: "" } },
    legislation: [source],
    practice: [],
  };
  const registry = testRegistry("xx", plugin);
  let ctx: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => { ctx = await createTestDb("xx", { name: "Test", language: "ru", ftsConfig: "russian" }); });
  afterAll(() => ctx.close());

  const ingest = () => ingestLegislation({ jurisdiction: "xx" }, { db: ctx.db, registry });
  const rows = (path: string) =>
    ctx.db.select().from(provisions).where(eq(provisions.path, path)).orderBy(provisions.validFrom);

  it("writes acts and provisions", async () => {
    snapshot = [rev("Первая редакция", "2019-01-01"), { ...rev("Не меняется", "2019-01-01"), path: "art:2", label: "ст. 2" }];
    const stats = await ingest();
    expect(stats).toMatchObject({ acts: 1, provisions: 2, revisions: 2, skipped: 0, errors: [] });
    expect((await ctx.db.select().from(acts)).map((a) => a.externalId)).toEqual(["t-1"]);
    expect((await rows("art:1"))[0]).toMatchObject({ validFrom: "2019-01-01", validTo: null, jurisdiction: "xx", ftsConfig: "russian" });
  });

  it("re-import is idempotent", async () => {
    const stats = await ingest();
    expect(stats).toMatchObject({ acts: 1, revisions: 0, skipped: 2, errors: [] });
    expect(await ctx.db.select().from(provisions)).toHaveLength(2);
  });

  it("a changed article closes the old revision and opens a new one; unchanged stay untouched", async () => {
    const before = await rows("art:2");
    snapshot = [rev("Вторая редакция", "2021-06-01"), { ...rev("Не меняется", "2021-06-01"), path: "art:2", label: "ст. 2" }];
    const stats = await ingest();
    expect(stats).toMatchObject({ revisions: 1, skipped: 1 });
    const art1 = await rows("art:1");
    expect(art1.map((r) => [r.text, r.validFrom, r.validTo])).toEqual([
      ["Первая редакция", "2019-01-01", "2021-06-01"],
      ["Вторая редакция", "2021-06-01", null],
    ]);
    expect(await rows("art:2")).toEqual(before);
  });

  it("resolveProvision returns the revision in force on the date", async () => {
    const [v1, v2] = await rows("art:1");
    const at = (date: string, actId = "t-1") => resolveProvision({ jurisdiction: "xx", actId, path: "art:1", date }, { db: ctx.db });
    expect(await at("2018-12-31")).toBeNull();
    expect(await at("2019-05-05")).toEqual({ provisionId: v1!.id, changedSince: true });
    expect(await at("2021-05-31")).toEqual({ provisionId: v1!.id, changedSince: true });
    expect(await at("2021-06-01")).toEqual({ provisionId: v2!.id, changedSince: false });
    const [actRow] = await ctx.db.select().from(acts).where(and(eq(acts.externalId, "t-1")));
    expect((await at("2019-05-05", actRow!.id))?.provisionId).toBe(v1!.id);
    expect(await at("2019-05-05", "nope")).toBeNull();
  });

  it("a corrected text replaces the stored one in place: links survive, the old embedding is dropped, dry and repeated runs write nothing", async () => {
    const embedding = Array.from({ length: EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0));
    snapshot = [
      { ...rev("Порядок", "2020-01-01"), path: "art:12", label: "ст. 12" }, // an older parser had lost the text
      { ...rev("Верный текст", "2020-01-01"), path: "art:13", label: "ст. 13" },
    ];
    await ingest();
    await ctx.db.update(provisions).set({ embedding });
    const everything = async () => ({
      provisions: await ctx.db.select().from(provisions).orderBy(provisions.id),
      acts: await ctx.db.select().from(acts),
      sources: await ctx.db.select().from(sources),
    });
    const before = await everything();
    const [old] = await rows("art:12");

    snapshot = [
      { ...rev("Полный текст статьи.", "2020-01-01", { validTo: "2023-01-01" }), path: "art:12", label: "ст. 12" },
      { ...rev("Полный текст новой редакции.", "2023-01-01", { validTo: null }), path: "art:12", label: "ст. 12" },
      snapshot[1]!,
    ];
    const run = (dry: boolean) => ingestLegislation({ jurisdiction: "xx", dry, fromCache: true }, { db: ctx.db, registry });
    const planned = await run(true);
    expect(await everything()).toEqual(before);
    expect(planned.changes).toEqual([
      {
        act: "t-1", newRevisions: 1, textChanged: 1, datesChanged: 0, removed: 0, articlesChanged: 1,
        charsAdded: "Полный текст статьи.".length - "Порядок".length, charsRemoved: 0, embeddingsReset: 1, articlesToEmbed: 1,
      },
    ]);

    expect(await run(false)).toEqual(planned);
    const after = await everything();
    const [v1, v2, ...rest] = await rows("art:12");
    expect(rest).toEqual([]);
    expect(v1).toMatchObject({ id: old!.id, text: "Полный текст статьи.", validTo: "2023-01-01", embedding: null });
    expect(v2).toMatchObject({ text: "Полный текст новой редакции.", validFrom: "2023-01-01", validTo: null });
    expect((await rows("art:13"))[0]!.embedding).toEqual(embedding);

    expect((await run(false)).changes).toEqual([]);
    expect(await everything()).toEqual(after);
  });

  it("links to a removed duplicate move to the revision that replaces it, in the copy inside the card too", async () => {
    const units = { path: "art:14", label: "ст. 14" };
    snapshot = [
      { ...rev("Порядок", "2020-01-01", { validTo: "2022-01-01" }), ...units },
      { ...rev("Текст.", "2022-01-01", { validTo: null }), ...units },
    ];
    await ingest();
    const [kept, duplicate] = await rows("art:14");
    await ctx.db.insert(domains).values({ slug: "a/b", area: "a", name: "b", taxonomy: {}, outcomes: {} });
    const [decision] = await ctx.db
      .insert(decisions)
      .values({
        jurisdiction: "xx", domain: "a/b", court: "Суд", instance: "first", decisionDate: "2023-01-01", caseNumber: "1",
        caseNumberNormalized: "1", text: "т", contentHash: "h", ftsConfig: "russian",
      })
      .returning();
    const data = { summary: "s", provisions: [{ raw_ref: "ст. 14", provision_id: duplicate!.id }] };
    const [card] = await ctx.db.insert(caseCards).values({ decisionId: decision!.id, jurisdiction: "xx", domain: "a/b", data }).returning();
    await ctx.db.insert(cardProvisions).values({ cardId: card!.id, jurisdiction: "xx", rawRef: "ст. 14", provisionId: duplicate!.id });

    snapshot = [{ ...rev("Текст.", "2020-01-01", { validTo: null }), ...units }];
    expect((await ingest()).changes).toMatchObject([{ removed: 1, newRevisions: 0, textChanged: 1 }]);
    expect((await rows("art:14")).map((r) => [r.id, r.text, r.validFrom, r.validTo])).toEqual([[kept!.id, "Текст.", "2020-01-01", null]]);
    expect((await ctx.db.select().from(cardProvisions))[0]!.provisionId).toBe(kept!.id);
    expect((await ctx.db.select().from(caseCards))[0]!.data).toEqual({ summary: "s", provisions: [{ raw_ref: "ст. 14", provision_id: kept!.id }] });
    expect((await ingest()).changes).toEqual([]);
  });

  it("never runs several sources implicitly", async () => {
    const two = testRegistry("xx", { ...plugin, legislation: [source, { ...source, id: "network" }] });
    await expect(ingestLegislation({ jurisdiction: "xx" }, { db: ctx.db, registry: two })).rejects.toThrow(/source.*mem, network/i);
    expect((await ingestLegislation({ jurisdiction: "xx", sourceId: "mem" }, { db: ctx.db, registry: two })).errors).toEqual([]);
  });

  it("a source that failed is not marked as synced", async () => {
    const failing = { ...source, id: "failing", async *fetchRevisions() { throw new Error("boom"); } };
    await ingestLegislation({ jurisdiction: "xx" }, { db: ctx.db, registry: testRegistry("xx", { ...plugin, legislation: [failing] }) });
    const [row] = await ctx.db.select().from(sources).where(eq(sources.code, "failing"));
    expect(row!.lastSyncedAt).toBeNull();
  });

  it("reports adapter failures in stats.errors without throwing", async () => {
    const bad: JurisdictionPlugin = { ...plugin, legislation: [{ ...source, id: "bad", async *fetchRevisions() { throw new Error("boom"); } }] };
    const stats = await ingestLegislation({ jurisdiction: "xx" }, { db: ctx.db, registry: testRegistry("xx", bad) });
    expect(stats.errors).toEqual([{ ref: "bad:t-1", error: "boom" }]);
    expect(stats.acts).toBe(0);
  });
});
