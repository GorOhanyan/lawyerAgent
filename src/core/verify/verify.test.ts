import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeQuery } from "@/core/analytics";
import { parsedQuery, pipelineProvider, seedCards, QUOTE, type Seed } from "@/core/analytics/fixtures";
import { createTestClient, testModels } from "@/core/llm/testing";
import type { Report } from "@/core/types";
import { applyQuoteChecks, buildCriticDraft, CRITIC_CHECKLIST, runCritic, verifyQuotes, verifyReport } from "./index";

let seed: Seed;
let report: Report;
beforeAll(async () => {
  seed = await seedCards();
  const { llm } = createTestClient(pipelineProvider());
  report = (await analyzeQuery({ q: parsedQuery(), decisionIds: Object.values(seed.decisions) }, { llm, db: seed.db })).report;
});
afterAll(() => seed.close());

const clone = <T,>(x: T): T => structuredClone(x);
/** A text that copies the numbers from the claims: passes the deterministic checks. */
const goodText = () => {
  const lines = report.claims.map((c, i) => (c.text.startsWith("Дело ") ? `> «${QUOTE}» [${i + 1}]` : `${c.text} [${i + 1}]`));
  return `${lines.join("\n")}\n\n## Ограничения ответа\n- найдено ${report.limitations.relevant} из ${report.limitations.checked}`;
};

describe("verifyQuotes", () => {
  it("accepts verbatim quotes of examples and claim sources", async () => {
    const checks = await verifyQuotes(report, { db: seed.db });
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it("rejects an invented quote and a shifted offset (found elsewhere -> foundAt)", async () => {
    const bad = clone(report);
    const ex = bad.scenarios[0]!.examples[0]!;
    bad.scenarios[0]!.examples.push({ ...ex, quote: "Суд признал, что ответчик находился в местах лишения свободы", offset: ex.offset });
    bad.scenarios[0]!.examples.push({ ...ex, offset: ex.offset + 3 });
    const checks = await verifyQuotes(bad, { db: seed.db });
    const invented = checks.find((c) => c.quote.startsWith("Суд признал"))!;
    expect(invented.ok).toBe(false);
    expect(invented.foundAt).toBeUndefined();
    const shifted = checks.find((c) => c.offset === ex.offset + 3)!;
    expect(shifted).toMatchObject({ ok: false, foundAt: ex.offset });
  });

  it("a quote at the very end of the decision passes; one that overruns the end fails", async () => {
    const text = "Суд установил обстоятельства дела. РЕШИЛ: в удовлетворении иска отказать";
    const tail = "в удовлетворении иска отказать";
    const ex = report.scenarios[0]!.examples[0]!;
    const mk = (quote: string, offset: number) => {
      const r = clone(report);
      r.scenarios[0]!.examples = [{ ...ex, quote, offset }];
      r.claims = [];
      return verifyQuotes(r, { decisionText: async () => text });
    };
    expect(await mk(tail, text.length - tail.length)).toEqual([expect.objectContaining({ ok: true })]);
    expect(await mk(text, 0)).toEqual([expect.objectContaining({ ok: true })]);
    const over = await mk(`${tail}.`, text.length - tail.length);
    expect(over[0]).toMatchObject({ ok: false });
    expect(over[0]!.foundAt).toBeUndefined();
    expect((await mk(tail, text.length))[0]).toMatchObject({ ok: false });
  });

  it("an unknown case id fails; decisionText override is used (eval)", async () => {
    const bad = clone(report);
    bad.scenarios[0]!.examples = [{ case_id: "00000000-0000-4000-8000-000000000000", quote: "x y z", offset: 0 }];
    bad.claims = [];
    const calls: string[] = [];
    const checks = await verifyQuotes(bad, { decisionText: async (id) => (calls.push(id), undefined) });
    expect(checks).toEqual([expect.objectContaining({ ok: false })]);
    expect(calls).toHaveLength(1);
  });

  it("applyQuoteChecks drops failed quotes, their claims, and notes it in limitations", async () => {
    const bad = clone(report);
    const ex = bad.scenarios[0]!.examples[0]!;
    bad.scenarios[0]!.examples.push({ ...ex, quote: "выдуманная цитата, которой нет в тексте", offset: 5 });
    bad.claims.push({ text: "Дело: «выдуманная цитата, которой нет в тексте»", sources: [{ kind: "case", case_id: ex.case_id, quote: "выдуманная цитата, которой нет в тексте", offset: 5 }] });
    const cleaned = applyQuoteChecks(bad, await verifyQuotes(bad, { db: seed.db }));
    expect(cleaned.scenarios[0]!.examples).toHaveLength(report.scenarios[0]!.examples.length);
    expect(cleaned.claims).toHaveLength(report.claims.length);
    expect(cleaned.limitations.notes.at(-1)).toMatch(/1 цитат исключены/);
    expect((await verifyQuotes(cleaned, { db: seed.db })).every((c) => c.ok)).toBe(true);
  });
});

describe("critic", () => {
  it("checklist covers sources, numbers, scenarios, limitations", () => {
    expect(CRITIC_CHECKLIST.map((c) => c.id)).toEqual(expect.arrayContaining(["sources", "numbers", "scenarios", "limitations"]));
  });

  it("passes a faithful text; critic models are never from the synth vendor", async () => {
    const provider = pipelineProvider();
    const { llm } = createTestClient(provider);
    const r = await runCritic(goodText(), report, { llm });
    expect(r.issues).toEqual([]);
    expect(r.passed).toBe(true);
    const used = provider.requests.map((x) => x.model);
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((m) => !m.startsWith("vendor-a/"))).toBe(true);
    expect(used).toContain(testModels.critic);
  });

  it("catches a doctored report: model says 'утверждение без источника' -> not passed", async () => {
    const doctored = clone(report);
    doctored.claims.push({ text: "Суды всегда отказывают", sources: [] as never });
    const provider = pipelineProvider({
      [testModels.critic]: { issues: [{ check: "sources", severity: "blocker", fragment: "Суды всегда отказывают", comment: "утверждение без источника" }] },
    });
    const { llm } = createTestClient(provider);
    const r = await runCritic(goodText(), doctored, { llm });
    expect(r.passed).toBe(false);
    expect(r.issues.some((i) => i.model === testModels.critic && /без источника/.test(i.comment))).toBe(true);
    // the deterministic check catches it even if the model would stay silent
    expect(r.issues.some((i) => i.model === "code" && i.check === "sources")).toBe(true);
  });

  it("deterministic checks: wrong percent, unknown [C#], missing scenario, missing limitations, foreign quote", async () => {
    const { llm } = createTestClient(pipelineProvider());
    const t = goodText().replace(/67%/g, "72%");
    const r1 = await runCritic(t, report, { llm });
    expect(r1.passed).toBe(false);
    expect(r1.issues).toEqual(expect.arrayContaining([expect.objectContaining({ check: "numbers", severity: "blocker" })]));

    const r2 = await runCritic(`${goodText()}\n> «цитата из головы» [C999]\nn=77`, report, { llm });
    const checks = r2.issues.map((i) => i.check);
    expect(checks).toEqual(expect.arrayContaining(["format", "quotes", "numbers"]));

    const r3 = await runCritic("Просто текст без всего", report, { llm });
    expect(r3.issues.map((i) => i.check)).toEqual(expect.arrayContaining(["scenarios", "limitations"]));
  });

  it("a critic outage is a failure, not a silent pass", async () => {
    const { llm } = createTestClient(
      pipelineProvider({ [testModels.critic]: new Error("down"), [testModels.council[1]!]: new Error("down"), [testModels.council[2]!]: new Error("down") }),
      { retry: { attempts: 1 } },
    );
    const r = await runCritic(goodText(), report, { llm });
    expect(r.passed).toBe(false);
    expect(r.issues.some((i) => /Критик недоступен/.test(i.comment))).toBe(true);
  });

  it("only the author's vendor is configured: the critic still runs, the setup warning does not flag the report", async () => {
    const only = pipelineProvider({ "vendor-a/critic": { issues: [] } });
    const { llm } = createTestClient(only, { models: { ...testModels, critic: "vendor-a/critic", council: ["vendor-a/m1"] } });
    const r = await runCritic(goodText(), report, { llm });
    expect(only.requests.map((x) => x.model)).toEqual(["vendor-a/critic"]);
    expect(r.issues).toEqual([expect.objectContaining({ check: "config", severity: "minor", model: "code" })]);
    expect(r.issues[0]!.comment).toMatch(/LLM_CRITIC_MODEL/);
    expect(r.passed).toBe(true);
  });

  it("the critic sees the computed numbers and the claims with their sources", () => {
    const draft = buildCriticDraft("текст", report);
    expect(draft).toContain("РАСЧЁТ");
    expect(draft).toContain("[C1]");
    expect(draft).toContain("stat:scenarios[0]");
  });
});

describe("verifyReport", () => {
  it("passes only when quotes and critic pass", async () => {
    const { llm } = createTestClient(pipelineProvider());
    expect((await verifyReport(goodText(), report, { llm, db: seed.db })).passed).toBe(true);
    const bad = clone(report);
    bad.scenarios[0]!.examples[0]!.quote = "выдуманная цитата, которой нет";
    const v = await verifyReport(goodText(), bad, { llm, db: seed.db });
    expect(v.quotes.some((q) => !q.ok)).toBe(true);
    expect(v.passed).toBe(false);
  });
});
