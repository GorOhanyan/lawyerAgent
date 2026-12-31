/** Full recomputation of case numbers, dispute groups and final outcomes over data written by older versions. */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { getRegistry, type RawDecision } from "@/plugins/registry";
import { regroup, upsertDecision } from "./index";
import type { AnyDb } from "./store";
import { createTestDb } from "./testing";

const J = "ru";
const D = "civil/land";
const registry = getRegistry();
const { decisions, caseCards } = schema;
let db: AnyDb;
let close: () => Promise<void>;
let id: Record<"first" | "appeal" | "cassation" | "other" | "truncated" | "referring", string>;

const up = async (o: Partial<RawDecision> & { caseNumber: string; text: string }) =>
  (await upsertDecision(
    { externalId: o.text, court: "Люберецкий городской суд", instance: "first", decisionDate: "2022-10-01", ...o, jurisdiction: J, domain: D },
    { db, registry },
  )).id;
const card = (decisionId: string, group: string, outcome: string, finalOutcome: string, labelStatus: "agreed" | "disputed" = "agreed") =>
  db.insert(caseCards).values({ decisionId, caseGroupId: group, jurisdiction: J, domain: D, data: {}, outcome, finalOutcome, labelStatus });
const run = (dry = false) => regroup({ jurisdiction: J, dry }, { db, registry });
const snapshot = async () => ({
  decisions: await db.select().from(decisions).orderBy(decisions.id),
  cards: await db.select().from(caseCards).orderBy(caseCards.id),
});
const decision = async (key: keyof typeof id) => (await db.select().from(decisions).where(eq(decisions.id, id[key])))[0]!;
const finalOf = async (key: keyof typeof id) => (await db.select().from(caseCards).where(eq(caseCards.decisionId, id[key])))[0]!.finalOutcome;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await syncPlugins(db as never, registry);
});
afterAll(() => close());

beforeEach(async () => {
  await db.delete(decisions);
  const cassationCourt = "Первый кассационный суд общей юрисдикции";
  id = {
    first: await up({ caseNumber: "2-1/2022", text: "первая" }),
    appeal: await up({ caseNumber: "33-1/2023", text: "апелляция на решение Люберецкого городского суда", instance: "appeal", decisionDate: "2023-02-01", court: "Московский областной суд", metadata: { relatedCaseNumbers: ["2-1/2022"] } }),
    cassation: await up({ caseNumber: "88-1/2023", text: "кассация на определение Московского областного суда", instance: "cassation", decisionDate: "2023-08-01", court: cassationCourt, metadata: { relatedCaseNumbers: ["33-1/2023"] } }),
    other: await up({ caseNumber: "2-2/2022", text: "другое дело" }),
    truncated: await up({ caseNumber: "2-1-85/2026", text: "Дело № 2-1-85/2026\nобрезанный номер", decisionDate: "2026-02-01", metadata: { title: "Решение № 2-1-85/2026" } }),
    referring: await up({ caseNumber: "33-85/2026", text: "Дело № 33-85/2026 (2-1-85/2026)\nссылка на обрезанный номер, решение Люберецкого городского суда", instance: "appeal", decisionDate: "2026-04-01", court: "Московский областной суд", metadata: { relatedCaseNumbers: ["1-85/2026"] } }),
  };
  // What earlier versions left behind: a truncated number, a group torn apart by an incremental import with an
  // unrelated decision glued to it, an annulled ruling as the final outcome, a disputed label as the final outcome.
  await db.update(decisions).set({ caseNumber: "1-85/2026", caseNumberNormalized: "1-85/2026" }).where(eq(decisions.id, id.truncated));
  await db.update(decisions).set({ caseGroupId: id.appeal }).where(eq(decisions.id, id.cassation));
  await db.update(decisions).set({ caseGroupId: id.first }).where(eq(decisions.id, id.other));
  await card(id.first, id.first, "granted", "granted");
  await card(id.appeal, id.appeal, "denied", "denied");
  await card(id.cassation, id.appeal, "remanded", "denied");
  await card(id.other, id.first, "denied", "granted");
  await card(id.truncated, id.truncated, "granted", "granted", "disputed");
});

describe("regroup", () => {
  it("repairs numbers, groups and final outcomes and reports every change", async () => {
    const r = await run();
    expect(await decision("truncated")).toMatchObject({ caseNumber: "2-1-85/2026", caseNumberNormalized: "2-1-85/2026" });
    expect((await decision("referring")).metadata.relatedCaseNumbers).toEqual(["2-1-85/2026"]);
    expect((await decision("referring")).caseGroupId).toBe(id.truncated);
    expect((await decision("appeal")).caseGroupId).toBe(id.first);
    expect((await decision("cassation")).caseGroupId).toBe(id.first);
    expect((await decision("other")).caseGroupId).toBe(id.other);
    const cards = await db.select().from(caseCards);
    for (const c of cards) expect(c.caseGroupId).toBe((await db.select().from(decisions).where(eq(decisions.id, c.decisionId)))[0]!.caseGroupId);

    expect(await Promise.all((["first", "appeal", "cassation", "other", "truncated"] as const).map(finalOf))).toEqual([null, null, null, "denied", null]);

    expect(r).toMatchObject({ decisions: 6, cards: 5, disputes: { before: 4, after: 3 } });
    expect(r.numbers).toEqual([{ decisionId: id.truncated, from: "1-85/2026", to: "2-1-85/2026" }]);
    expect(r.groups.map((g) => g.decisionId).sort()).toEqual([id.appeal, id.cassation, id.other, id.referring].sort());
    expect(r.finalOutcomes).toHaveLength(5);
    expect(r.finalOutcomes).toContainEqual(expect.objectContaining({ decisionId: id.other, from: "granted", to: "denied" }));
  });

  it("is idempotent: a second run changes nothing", async () => {
    await run();
    const before = await snapshot();
    const again = await run();
    expect(again).toMatchObject({ numbers: [], related: 0, groups: [], finalOutcomes: [], cardsUpdated: 0 });
    expect(await snapshot()).toEqual(before);
  });

  it("--dry reports the same changes and writes nothing", async () => {
    const before = await snapshot();
    const planned = await run(true);
    expect(await snapshot()).toEqual(before);
    expect(await run()).toEqual(planned);
  });
});
