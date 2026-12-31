/** Re-linking of stored norms over links left by older matching rules and an older copy of the legislation. */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import type { LegislationDb } from "@/core/ingest/legislation";
import { createTestDb } from "@/core/ingest/practice/testing";
import { getRegistry } from "@/plugins/registry";
import { relinkProvisions, type RelinkReport } from "./relink";

const J = "ru";
const DOMAIN = "civil/consumer";
const DATE = "2023-05-01";
const registry = getRegistry();
const { acts, cardProvisions, caseCards, decisions, provisions } = schema;

let db: LegislationDb;
let close: () => Promise<void>;
let cardId: string;
/** Provision id by "act path (start of the edition)". */
const norm: Record<string, string> = {};
let planned: RelinkReport;

const GK = (path: string, from = "2020-01-01") => `ГК РФ ${path} (${from})`;
const ZPP = "2300-1 art:15 (2020-01-01)";
const FIN = "123-ФЗ art:9 (2020-01-01)";
const KOAP = "195-ФЗ art:12.9 (2020-01-01)";
const KAS = "21-ФЗ art:5 (2020-01-01)";

/** Reference, link before, link after; null = no link. */
const CASES: [rawRef: string, before: string | null, after: string | null][] = [
  // links to another act
  ["ст. 9 Федерального закона № 151-ФЗ", GK("art:9"), null],
  ["ст. 9, 12 Федерального закона № 151-ФЗ", GK("art:9"), null],
  ["ст. 15 Закона РФ от 07.02.1992 № 2300-1", GK("art:15"), ZPP],
  ["ст. 15 ГК РСФСР", GK("art:15"), null],
  ["ст. 9 Федерального закона от 22.07.2008 № 123-ФЗ", FIN, null], // the stored 123-ФЗ is of 2018
  // correct links
  ["ст. 15 ГК РФ", GK("art:15"), GK("art:15")],
  ["ст. 333 ГК РФ", GK("art:333/part:1"), GK("art:333/part:1")], // more precise than the reference
  ["ст. 15 Закона о защите прав потребителей", ZPP, ZPP],
  ["ст. 9 Федерального закона от 04.06.2018 № 123-ФЗ", FIN, FIN],
  // codes stored without a short title keep their links
  ["ст. 12.9 КоАП РФ", KOAP, KOAP],
  ["ст. 12.9 Кодекса Российской Федерации об административных правонарушениях", null, KOAP],
  ["ст. 5 КАС РФ", KAS, KAS],
  // another unit of the same act
  ["п. 1 ст. 333 ГК РФ", GK("art:333"), GK("art:333/part:1")],
  ["ст. 15 ГК РФ", GK("art:9"), GK("art:15")],
  ["ст. 999 ГК РФ", GK("art:9"), null],
  // empty links
  ["статья 15 Гражданского кодекса Российской Федерации", null, GK("art:15")],
  ["ст. 999 ГК РФ", null, null],
  // the edition of the decision date
  ["ст. 10 ГК РФ", GK("art:10"), GK("art:10", "2023-01-01")],
  ["ст. 10, 15 ГК РФ", GK("art:10"), GK("art:10", "2023-01-01")],
  // more than one reading: nothing is guessed
  ["ст. 15, 1064 ГК РФ", GK("art:15"), GK("art:15")],
  ["ст. 15, 1064 ГК РФ", null, null],
  ["ст. 9-15 ГК РФ", null, null],
  ["ст. 15", null, null],
  ["ст. 15", GK("art:15"), GK("art:15")],
  ["п. 2 ст. 20 ГК РФ", null, null], // the article has both "2." and "2)"
];

const run = (dry = false) => relinkProvisions({ jurisdiction: J, dry }, { db, registry });
const links = () => db.select().from(cardProvisions).orderBy(cardProvisions.startOffset);
const snapshot = async () => ({ links: await links(), cards: await db.select().from(caseCards) });

async function addAct(act: { externalId: string; number: string; title: string; shortTitle?: string; adoptedAt: string }, units: [path: string, from?: string, to?: string][]) {
  const [row] = await db.insert(acts).values({ jurisdiction: J, kind: "law", ...act }).returning();
  for (const [path, validFrom = "2020-01-01", validTo] of units) {
    const [stored] = await db
      .insert(provisions)
      .values({ actId: row!.id, jurisdiction: J, path, label: path, text: path, validFrom, validTo, contentHash: path, ftsConfig: "russian" })
      .returning();
    norm[`${act.externalId} ${path} (${validFrom})`] = stored!.id;
  }
}

beforeAll(async () => {
  const ctx = await createTestDb();
  close = ctx.close;
  db = ctx.db as unknown as LegislationDb;
  await syncPlugins(db as never, registry);
  await addAct({ externalId: "ГК РФ", number: "51-ФЗ", title: "Гражданский кодекс Российской Федерации", shortTitle: "ГК РФ", adoptedAt: "1994-11-30" }, [
    ["art:9"], ["art:15"], ["art:20"], ["art:20/part:2"], ["art:20/item:2"], ["art:333"], ["art:333/part:1"],
    ["art:10", "2020-01-01", "2023-01-01"], ["art:10", "2023-01-01", "2024-01-01"], ["art:10", "2024-01-01"],
  ]);
  await addAct(
    { externalId: "2300-1", number: "2300-1", title: "О защите прав потребителей", shortTitle: "Закон о защите прав потребителей", adoptedAt: "1992-02-07" },
    [["art:15"]],
  );
  await addAct(
    { externalId: "123-ФЗ", number: "123-ФЗ", title: "Об уполномоченном по правам потребителей финансовых услуг", shortTitle: "Закон о финансовом уполномоченном", adoptedAt: "2018-06-04" },
    [["art:9"]],
  );

  await addAct(
    { externalId: "195-ФЗ", number: "195-ФЗ", title: "Кодекс Российской Федерации об административных правонарушениях", adoptedAt: "2001-12-30" },
    [["art:12.9"]],
  );
  await addAct(
    { externalId: "21-ФЗ", number: "21-ФЗ", title: "Кодекс административного судопроизводства Российской Федерации", adoptedAt: "2015-03-08" },
    [["art:5"]],
  );

  const [decision] = await db
    .insert(decisions)
    .values({
      jurisdiction: J, domain: DOMAIN, court: "Суд", instance: "first", decisionDate: DATE, caseNumber: "2-1/2023",
      caseNumberNormalized: "2-1/2023", text: "текст", contentHash: "h", ftsConfig: "russian",
    } as typeof decisions.$inferInsert)
    .returning();
  const copy = CASES.map(([raw_ref, before]) => ({ raw_ref, provision_id: before && norm[before]!, quote: "цитата" }));
  const [card] = await db
    .insert(caseCards)
    .values({ decisionId: decision!.id, jurisdiction: J, domain: DOMAIN, data: { summary: "s", provisions: copy } })
    .returning();
  cardId = card!.id;
  for (const [i, [rawRef, before]] of CASES.entries()) {
    const changedSince = before ? before.includes("art:10 ") : null;
    await db.insert(cardProvisions).values({ cardId, jurisdiction: J, rawRef, provisionId: before && norm[before]!, changedSince, startOffset: i });
  }
});
afterAll(() => close());

describe("relinkProvisions", () => {
  it("a dry run reports the changes and writes nothing", async () => {
    const before = await snapshot();
    planned = await run(true);
    expect(await snapshot()).toEqual(before);
    expect(planned).toMatchObject({ links: CASES.length, cardsUpdated: 1 });
  });

  it("corrects or removes wrong links, fills empty ones, leaves correct and unclear ones alone", async () => {
    expect(await run()).toEqual(planned);
    const after = await links();
    const nameOf = (id: string | null) => id && Object.keys(norm).find((k) => norm[k] === id);
    expect(after.map((l) => [l.rawRef, nameOf(l.provisionId)])).toEqual(CASES.map(([rawRef, , to]) => [rawRef, to]));
    for (const l of after) expect(l.changedSince).toBe(l.provisionId ? l.rawRef.startsWith("ст. 10") : null);

    const count = (kind: string) => planned.changes.filter((c) => c.kind === kind).length;
    expect(["act", "unit", "edition", "linked", "removed"].map(count)).toEqual([1, 2, 2, 2, 5]);
    expect(planned.untouched).toEqual({
      "act unclear": { linked: 1, empty: 1 },
      "article, part or item unclear": { linked: 2, empty: 3 },
      "norm not in the database on the decision date": { linked: 0, empty: 1 },
    });
  });

  it("keeps the copy in the card in step and does not touch the rest of the card", async () => {
    const [card] = await db.select().from(caseCards).where(eq(caseCards.id, cardId));
    const copy = CASES.map(([raw_ref, , after]) => ({ raw_ref, provision_id: after && norm[after]!, quote: "цитата" }));
    expect(card!.data).toEqual({ summary: "s", provisions: copy });
  });

  it("a second run changes nothing", async () => {
    const before = await snapshot();
    expect(await run()).toMatchObject({ changes: [], changedSince: 0, cardsUpdated: 0 });
    expect(await snapshot()).toEqual(before);
  });
});
