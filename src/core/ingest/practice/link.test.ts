/** Conservative instance linking + final_outcome recomputation. */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { getRegistry, type RawDecision } from "@/plugins/registry";
import { computeFinalOutcome, type ExtractDb } from "@/core/extract";
import { linkInstances, upsertDecision } from "./index";
import type { AnyDb } from "./store";
import { createTestDb } from "./testing";

const J = "ru";
const D = "civil/land";
const registry = getRegistry();
let db: AnyDb;
let close: () => Promise<void>;

const up = (o: Partial<RawDecision> & { caseNumber: string; text: string }) =>
  upsertDecision(
    { externalId: o.caseNumber + o.text, court: "Люберецкий городской суд", instance: "first", decisionDate: "2023-03-01", ...o, jurisdiction: J, domain: D },
    { db, registry },
  ).then((r) => r.id);
const groupOf = async (id: string) =>
  (await db.select({ g: schema.decisions.caseGroupId }).from(schema.decisions).where(eq(schema.decisions.id, id)))[0]!.g;
const card = async (decisionId: string, outcome: string) => {
  const [dec] = await db.select().from(schema.decisions).where(eq(schema.decisions.id, decisionId));
  await db.insert(schema.caseCards).values({
    decisionId,
    caseGroupId: dec!.caseGroupId,
    jurisdiction: J,
    domain: D,
    data: { outcome },
    outcome,
    labelStatus: "agreed",
  });
};
const finalOf = async (decisionId: string) =>
  (await db.select({ f: schema.caseCards.finalOutcome }).from(schema.caseCards).where(eq(schema.caseCards.decisionId, decisionId)))[0]!.f;
const link = (decisionIds?: string[]) => linkInstances({ jurisdiction: J, decisionIds }, { db, registry });

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await syncPlugins(db as never, registry);
});
afterAll(() => close());

describe("linkInstances: number collisions", () => {
  it("the same number in different courts of one level is NOT merged", async () => {
    const a = await up({ caseNumber: "2-100/2023", text: "дело 100 Люберцы" });
    const b = await up({ caseNumber: "2-100/2023", text: "дело 100 Тверь", court: "Тверской районный суд г. Москвы" });
    expect((await link()).groups).toBe(0);
    expect(await groupOf(a)).toBe(a);
    expect(await groupOf(b)).toBe(b);
  });

  it("the same number years apart is NOT merged; a higher instance before the lower one neither", async () => {
    const old = await up({ caseNumber: "2-200/2019", text: "дело 200 старое", decisionDate: "2019-02-01" });
    const fresh = await up({ caseNumber: "2-200/2019", text: "дело 200 новое", decisionDate: "2023-02-01", instance: "appeal" });
    const first = await up({ caseNumber: "А40-300/2023", text: "арбитраж 300 первая", decisionDate: "2023-09-01" });
    const early = await up({ caseNumber: "А40-300/2023", text: "арбитраж 300 апелляция раньше", decisionDate: "2023-01-01", instance: "appeal" });
    await link();
    expect(await groupOf(fresh)).toBe(fresh);
    expect(await groupOf(old)).toBe(old);
    expect(await groupOf(early)).toBe(early);
    expect(await groupOf(first)).toBe(first);
  });

  it("same court + same number + plausible dates still merge (instances of one dispute)", async () => {
    const f = await up({ caseNumber: "А41-400/2023", text: "400 первая", decisionDate: "2023-01-10", court: "Арбитражный суд Московской области" });
    const ap = await up({ caseNumber: "А41-400/2023", text: "400 апелляция", decisionDate: "2023-05-10", instance: "appeal", court: "Десятый арбитражный апелляционный суд" });
    expect((await link()).groups).toBeGreaterThanOrEqual(1);
    expect(await groupOf(ap)).toBe(f);
  });

  it("a related number resolving to two unrelated disputes is ambiguous: not merged; a unique one merges", async () => {
    const h1 = await up({ caseNumber: "2-500/2022", text: "500 Люберцы", decisionDate: "2022-10-01" });
    const h2 = await up({ caseNumber: "2-500/2022", text: "500 Тверь", decisionDate: "2022-10-05", court: "Тверской районный суд г. Москвы" });
    const ap = await up({ caseNumber: "33-9/2023", text: "апелляция 500", instance: "appeal", decisionDate: "2023-02-01", metadata: { relatedCaseNumbers: ["2-500/2022"] } });
    await link();
    expect(await groupOf(ap)).toBe(ap);
    expect(await groupOf(h1)).toBe(h1);
    expect(await groupOf(h2)).toBe(h2);

    const solo = await up({ caseNumber: "2-600/2022", text: "600 единственное", decisionDate: "2022-10-01" });
    const ap2 = await up({ caseNumber: "33-10/2023", text: "апелляция 600", instance: "appeal", decisionDate: "2023-02-01", metadata: { relatedCaseNumbers: ["2-600/2022"] } });
    await link([ap2]);
    expect(await groupOf(ap2)).toBe(solo);
  });

  it("a related number ignores a holder years away", async () => {
    const far = await up({ caseNumber: "2-700/2015", text: "700 давнее", decisionDate: "2015-10-01" });
    const ap = await up({ caseNumber: "33-11/2023", text: "апелляция 700", instance: "appeal", decisionDate: "2023-02-01", metadata: { relatedCaseNumbers: ["2-700/2015"] } });
    await link();
    expect(await groupOf(ap)).toBe(ap);
    expect(await groupOf(far)).toBe(far);
  });
});

describe("linkInstances: a declared number of another court", () => {
  it("an equal number alone does not join an appeal to another court's decision", async () => {
    const first = await up({ caseNumber: "2-830/2022", text: "830 первая", court: "Волжский городской суд", decisionDate: "2022-10-01" });
    const ap = await up({ caseNumber: "2-830/2022", text: "апелляция на решение Артемовского городского суда", instance: "appeal", decisionDate: "2023-02-01", court: "Приморский краевой суд" });
    await link();
    expect(await Promise.all([first, ap].map(groupOf))).toEqual([first, ap]);
  });

  it("is not merged unless the higher act names that court", async () => {
    const other = await up({ caseNumber: "2-800/2022", text: "800 чужое дело", court: "Благовещенский городской суд", decisionDate: "2022-10-01" });
    const ap = await up({
      caseNumber: "33-800/2023", instance: "appeal", decisionDate: "2023-02-01", court: "Верховный Суд Республики Марий Эл",
      text: "апелляция на решение Йошкар-Олинского городского суда по делу 800", metadata: { relatedCaseNumbers: ["2-800/2022"] },
    });
    const peer = await up({ caseNumber: "2-810/2022", text: "810 другой суд", court: "Тверской районный суд г. Москвы", decisionDate: "2022-10-01" });
    const same = await up({ caseNumber: "2-811/2022", text: "811 свой номер", decisionDate: "2022-11-01", metadata: { relatedCaseNumbers: ["2-810/2022"] } });
    await link();
    expect(await Promise.all([other, ap, peer, same].map(groupOf))).toEqual([other, ap, peer, same]);
  });

  it("is merged when the higher act names the court, in any grammatical case", async () => {
    const first = await up({ caseNumber: "2-820/2022", text: "820 первая", court: "Советский районный суд г. Ростова-на-Дону", decisionDate: "2022-10-01" });
    const ap = await up({
      caseNumber: "33-820/2023", instance: "appeal", decisionDate: "2023-02-01", court: "Ростовский областной суд",
      text: "апелляция на решение Советского районного суда города Ростова-на-Дону", metadata: { relatedCaseNumbers: ["2-820/2022"] },
    });
    await link([ap]);
    expect(await groupOf(ap)).toBe(first);
  });
});

describe("linkInstances: a higher act with a number used by several courts", () => {
  it("does not merge the disputes of different courts through a cassation act", async () => {
    const a = await up({ caseNumber: "2-1000/2023", text: "1000 Люберцы" });
    const b = await up({ caseNumber: "2-1000/2023", text: "1000 Тверь", court: "Тверской районный суд г. Москвы" });
    const c = await up({ caseNumber: "2-1000/2023", text: "1000 кассация", instance: "cassation", decisionDate: "2023-12-01", court: "Первый кассационный суд общей юрисдикции" });
    await link();
    expect(await Promise.all([a, b, c].map(groupOf))).toEqual([a, b, c]);
  });

  it("does not choose between two appeal courts either; the cassation follows the nearest instance", async () => {
    const f = await up({ caseNumber: "2-1100/2023", text: "1100 первая" });
    const a1 = await up({ caseNumber: "2-1100/2023", text: "1100 апелляция 1 на решение Люберецкого городского суда", instance: "appeal", decisionDate: "2023-07-01", court: "Московский областной суд" });
    await link([f, a1]);
    expect(await groupOf(a1)).toBe(f);
    const a2 = await up({ caseNumber: "2-1100/2023", text: "1100 апелляция 2 на решение Люберецкого городского суда", instance: "appeal", decisionDate: "2023-07-02", court: "Тверской областной суд" });
    await link([a2]);
    expect(await Promise.all([f, a1, a2].map(groupOf))).toEqual([f, a1, a2]);
  });

  it("an arbitration number is unique in the country: differently written court names do not split the dispute", async () => {
    const f1 = await up({ caseNumber: "А40-1200/2023", text: "1200 первая", court: "Арбитражный суд города Москвы", decisionDate: "2023-01-10" });
    const f2 = await up({ caseNumber: "А40-1200/2023", text: "1200 определение", court: "АС г. Москвы", decisionDate: "2023-02-10" });
    const ap = await up({ caseNumber: "А40-1200/2023", text: "1200 апелляция", instance: "appeal", decisionDate: "2023-06-10", court: "Девятый арбитражный апелляционный суд" });
    await link();
    expect(await Promise.all([f1, f2, ap].map(groupOf))).toEqual([f1, f1, f1]);
  });
});

describe("linkInstances: incremental import", () => {
  it("a new act joins the whole group, not only its direct neighbour", async () => {
    const first = await up({ caseNumber: "2-1300/2022", text: "1300 первая", decisionDate: "2022-10-01" });
    const appeal = await up({ caseNumber: "33-1300/2023", text: "1300 апелляция на решение Люберецкого городского суда", instance: "appeal", decisionDate: "2023-02-01", court: "Московский областной суд", metadata: { relatedCaseNumbers: ["2-1300/2022"] } });
    await link([first, appeal]);
    await card(first, "granted");
    await card(appeal, "denied");
    const cass = await up({ caseNumber: "88-1300/2023", text: "1300 кассация на определение Московского областного суда", instance: "cassation", decisionDate: "2023-08-01", court: "Первый кассационный суд общей юрисдикции", metadata: { relatedCaseNumbers: ["33-1300/2023"] } });
    await link([cass]);
    expect(await Promise.all([first, appeal, cass].map(groupOf))).toEqual([first, first, first]);
    expect(await finalOf(first)).toBeNull(); // the cassation act has no card yet
    await card(cass, "granted");
    await computeFinalOutcome(first, { db: db as unknown as ExtractDb, registry });
    expect(await finalOf(appeal)).toBe("granted");
  });

  it("a second holder of a number makes an earlier link ambiguous, as in a full import", async () => {
    const h1 = await up({ caseNumber: "2-1400/2022", text: "1400 Люберцы", decisionDate: "2022-10-01" });
    const ap = await up({ caseNumber: "33-1400/2023", text: "1400 апелляция", instance: "appeal", decisionDate: "2023-02-01", metadata: { relatedCaseNumbers: ["2-1400/2022"] } });
    await link([h1, ap]);
    expect(await groupOf(ap)).toBe(h1);
    const h2 = await up({ caseNumber: "2-1400/2022", text: "1400 Тверь", decisionDate: "2022-10-05", court: "Тверской районный суд г. Москвы" });
    await link([h2]);
    expect(await Promise.all([h1, ap, h2].map(groupOf))).toEqual([h1, ap, h2]);
  });

  it("importing in parts, in any order, gives the same groups as importing at once", async () => {
    const K1 = "Первый кассационный суд общей юрисдикции";
    const docs: Parameters<typeof up>[0][] = [
      { caseNumber: "2-1500/2022", text: "p первая", decisionDate: "2022-10-01" },
      { caseNumber: "33-1500/2023", text: "p апелляция\nна решение Люберецкого городского суда", instance: "appeal", decisionDate: "2023-02-01", court: "Московский областной суд", metadata: { relatedCaseNumbers: ["2-1500/2022"] } },
      { caseNumber: "88-1500/2023", text: "p кассация\nна определение Московского областного суда", instance: "cassation", decisionDate: "2023-08-01", court: K1, metadata: { relatedCaseNumbers: ["33-1500/2023"] } },
      { caseNumber: "2-1500/2022", text: "p повторно", decisionDate: "2023-11-01" },
      { caseNumber: "2-1600/2023", text: "q Люберцы" },
      { caseNumber: "2-1600/2023", text: "q Тверь", court: "Тверской районный суд г. Москвы" },
      { caseNumber: "2-1600/2023", text: "q кассация", instance: "cassation", decisionDate: "2023-12-01", court: K1 },
      { caseNumber: "А41-1700/2023", text: "r апелляция", instance: "appeal", decisionDate: "2023-05-10", court: "Десятый арбитражный апелляционный суд" },
      { caseNumber: "А41-1700/2023", text: "r первая", decisionDate: "2023-01-10", court: "Арбитражный суд Московской области" },
    ];
    /** Groups as sets of texts: ids differ between runs. */
    const partition = async (batches: number[][]) => {
      await db.delete(schema.decisions);
      for (const batch of batches) {
        const ids: string[] = [];
        for (const i of batch) ids.push(await up(docs[i]!));
        await link(ids);
      }
      const rows = await db.select({ text: schema.decisions.text, g: schema.decisions.caseGroupId }).from(schema.decisions);
      const byGroup = new Map<string, string[]>();
      for (const r of rows) byGroup.set(r.g!, [...(byGroup.get(r.g!) ?? []), r.text.split("\n")[0]!]);
      return [...byGroup.values()].map((g) => g.sort().join(" + ")).sort();
    };
    const whole = await partition([docs.map((_, i) => i)]);
    expect(whole).toEqual(["p апелляция + p кассация + p первая + p повторно", "q Люберцы", "q Тверь", "q кассация", "r апелляция + r первая"].sort());
    expect(await partition(docs.map((_, i) => [i]))).toEqual(whole);
    expect(await partition(docs.map((_, i) => [docs.length - 1 - i]))).toEqual(whole);
    expect(await partition([[2, 4], [6, 0, 8], [1, 5], [3, 7]])).toEqual(whole);
  });
});

describe("linkInstances: final_outcome follows the grouping", () => {
  it("recomputes final_outcome after linking and after an over-merged group is split", async () => {
    const first = await up({ caseNumber: "2-800/2023", text: "800 первая", decisionDate: "2023-01-10" });
    const appeal = await up({ caseNumber: "2-800/2023", text: "800 апелляция", decisionDate: "2023-05-10", instance: "appeal" });
    const stranger = await up({ caseNumber: "2-801/2023", text: "801 чужое дело", decisionDate: "2023-06-10", instance: "cassation", court: "Другой суд" });
    await card(first, "granted");
    await card(appeal, "denied");
    await card(stranger, "partially_granted");

    // the cards were written while every decision was its own group
    expect(await finalOf(first)).toBeNull();
    await link();
    expect(await groupOf(appeal)).toBe(first);
    expect(await finalOf(first)).toBe("denied");
    expect(await finalOf(appeal)).toBe("denied");
    expect(await finalOf(stranger)).toBeNull();

    // an older, looser linker glued the stranger into the group: final_outcome became "partially_granted"
    await db.update(schema.decisions).set({ caseGroupId: first }).where(eq(schema.decisions.id, stranger));
    await db.update(schema.caseCards).set({ caseGroupId: first, finalOutcome: "partially_granted" });
    await link();
    expect(await groupOf(stranger)).toBe(stranger); // the group falls apart ...
    expect(await groupOf(appeal)).toBe(first);
    expect(await finalOf(first)).toBe("denied"); // ... and the outcomes are recalculated on both sides
    expect(await finalOf(appeal)).toBe("denied");
    expect(await finalOf(stranger)).toBe("partially_granted");
    const [sc] = await db.select().from(schema.caseCards).where(eq(schema.caseCards.decisionId, stranger));
    expect(sc!.caseGroupId).toBe(stranger);
  });
});
