import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { getRegistry, type RawDecision } from "@/plugins/registry";
import { computeFinalOutcome, type ExtractDb } from "@/core/extract";
import { linkInstances, upsertDecision } from "./index";
import { createTestDb } from "./testing";
import type { AnyDb } from "./store";

const J = "ru";
const D = "civil/land";
const registry = getRegistry();

let db: AnyDb;
let close: () => Promise<void>;

const decision = (o: Partial<RawDecision> & { caseNumber: string; text: string }): RawDecision => ({
  externalId: o.externalId ?? o.caseNumber,
  court: "Районный суд",
  instance: "first",
  decisionDate: "2023-03-01",
  ...o,
});
const up = (o: Parameters<typeof decision>[0]) => upsertDecision({ ...decision(o), jurisdiction: J, domain: D }, { db, registry });
const groupOf = async (id: string) =>
  (await db.select({ g: schema.decisions.caseGroupId }).from(schema.decisions).where(eq(schema.decisions.id, id)))[0]!.g;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await syncPlugins(db as never, registry);
});
afterAll(() => close());

describe("upsertDecision", () => {
  const text = "Суд установил, что граница участка не согласована. ".repeat(60);

  it("writes decision and chunks that cite the text exactly", async () => {
    const r = await up({ caseNumber: "2-10/2023", text, court: "Люберецкий городской суд Московской области" });
    expect(r.duplicate).toBe(false);
    const [row] = await db.select().from(schema.decisions).where(eq(schema.decisions.id, r.id));
    expect(row).toMatchObject({
      caseNumberNormalized: "2-10/2023",
      ftsConfig: "russian",
      courtCode: "district",
      caseGroupId: r.id,
    });
    expect(row!.contentHash).toMatch(/^[0-9a-f]{64}$/);
    const cs = await db.select().from(schema.chunks).where(eq(schema.chunks.decisionId, r.id)).orderBy(schema.chunks.ord);
    expect(cs.length).toBeGreaterThan(1);
    for (const c of cs) expect(row!.text.slice(c.startOffset, c.endOffset)).toBe(c.text);
    expect(cs[0]!.startOffset).toBe(0);
    expect(cs.at(-1)!.endOffset).toBe(row!.text.length);
  });

  it("does not duplicate on re-import (even with different whitespace)", async () => {
    const a = await up({ caseNumber: "2-11/2023", text: "Текст решения один." });
    const b = await up({ caseNumber: "2-11/2023", text: "Текст  решения\nодин. ", externalId: "other-source-id" });
    expect(b).toEqual({ id: a.id, duplicate: true });
    const rows = await db.select().from(schema.decisions).where(eq(schema.decisions.caseNumber, "2-11/2023"));
    expect(rows).toHaveLength(1);
    const cs = await db.select().from(schema.chunks).where(eq(schema.chunks.decisionId, a.id));
    expect(cs).toHaveLength(1);
  });
});

describe("a decision that belongs to two domains", () => {
  const body = decision({ caseNumber: "2-12/2023", text: "Решение о разделе жилого дома и земельного участка." });
  const upIn = (domain: string) => upsertDecision({ ...body, jurisdiction: J, domain }, { db, registry });

  it("is stored in both, once in each, as one dispute", async () => {
    const land = await upIn("civil/land");
    const housing = await upIn("civil/housing");
    expect(housing.duplicate).toBe(false);
    expect(housing.id).not.toBe(land.id);
    expect(await upIn("civil/land")).toEqual({ id: land.id, duplicate: true });
    expect(await upIn("civil/housing")).toEqual({ id: housing.id, duplicate: true });
    const chunks = await db.select().from(schema.chunks).where(eq(schema.chunks.decisionId, housing.id));
    expect(chunks.map((c) => c.domain)).toEqual(["civil/housing"]);

    await linkInstances({ jurisdiction: J, decisionIds: [land.id, housing.id] }, { db, registry });
    expect(await groupOf(land.id)).toBe(await groupOf(housing.id));

    // the copy that has no card yet does not make the outcome of the labelled one unknown
    await db.insert(schema.caseCards).values({ decisionId: land.id, caseGroupId: await groupOf(land.id), jurisdiction: J, domain: "civil/land", data: {}, outcome: "granted", labelStatus: "agreed" });
    expect(await computeFinalOutcome((await groupOf(land.id))!, { db: db as unknown as ExtractDb, registry })).toBe("granted");
  });
});

describe("linkInstances", () => {
  it("groups instances with the same arbitration case number (one case - one vote)", async () => {
    const first = await up({ caseNumber: "а40-777/2023", text: "первая инстанция 777", decisionDate: "2023-02-01" });
    const appeal = await up({ caseNumber: "А40-777/2023", text: "апелляция 777", instance: "appeal", decisionDate: "2023-05-01" });
    const cass = await up({ caseNumber: "А40-777/2023", text: "кассация 777", instance: "cassation", decisionDate: "2023-08-01" });
    const other = await up({ caseNumber: "А40-778/2023", text: "другое дело 778" });
    const res = await linkInstances({ jurisdiction: J }, { db, registry });
    expect(res.groups).toBeGreaterThanOrEqual(1);
    expect(await groupOf(first.id)).toBe(first.id);
    expect(await groupOf(appeal.id)).toBe(first.id);
    expect(await groupOf(cass.id)).toBe(first.id);
    expect(await groupOf(other.id)).toBe(other.id);
  });

  it("chains magistrate -> district -> appeal through relatedCaseNumbers, incrementally", async () => {
    const appeal = await up({
      caseNumber: "33-555/2023",
      text: "апелляционное определение 555",
      instance: "appeal",
      decisionDate: "2023-06-01",
      metadata: { relatedCaseNumbers: ["2-1234/2022"] },
    });
    expect((await linkInstances({ jurisdiction: J, decisionIds: [appeal.id] }, { db, registry })).groups).toBe(0);

    const district = await up({ caseNumber: "2-1234/2022", text: "решение районного суда 1234", decisionDate: "2022-11-01" });
    expect((await linkInstances({ jurisdiction: J, decisionIds: [district.id] }, { db, registry })).groups).toBe(1);
    expect(await groupOf(appeal.id)).toBe(district.id);

    // the district number itself is the mirror's appeal reference
    const magistrate = await up({
      caseNumber: "2-88/2022",
      text: "решение мирового судьи 88",
      decisionDate: "2022-07-01",
      instance: "first",
      metadata: { relatedCaseNumbers: ["2-1234/2022"] },
    });
    await linkInstances({ jurisdiction: J, decisionIds: [magistrate.id] }, { db, registry });
    const g = await groupOf(magistrate.id);
    expect(g).toBe(magistrate.id); // earliest decision becomes the head
    expect(await groupOf(district.id)).toBe(g);
    expect(await groupOf(appeal.id)).toBe(g);
  });

  it("is idempotent and keeps unrelated decisions apart", async () => {
    const before = await db.select({ id: schema.decisions.id, g: schema.decisions.caseGroupId }).from(schema.decisions);
    await linkInstances({ jurisdiction: J }, { db, registry });
    const after = await db.select({ id: schema.decisions.id, g: schema.decisions.caseGroupId }).from(schema.decisions);
    expect(new Map(after.map((r) => [r.id, r.g]))).toEqual(new Map(before.map((r) => [r.id, r.g])));
  });
});
