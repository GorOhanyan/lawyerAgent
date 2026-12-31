import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeQuery, pct } from "@/core/analytics";
import { faithfulSynth, parsedQuery, pipelineProvider, seedCards, D, J, QUESTION, type Seed } from "@/core/analytics/fixtures";
import { schema } from "@/core/db";
import { createTestClient, testModels, type MockReply } from "@/core/llm/testing";
import { Report } from "@/core/types";
import { answerQuery, synthesizeReport, synthesizeVerified } from "./index";

let seed: Seed;
let report: Report;
beforeAll(async () => {
  seed = await seedCards();
  const { llm } = createTestClient(pipelineProvider());
  report = (await analyzeQuery({ q: parsedQuery(), decisionIds: Object.values(seed.decisions), checked: 20 }, { llm, db: seed.db })).report;
});
afterAll(() => seed.close());

const setup = (synth: MockReply) => {
  const provider = pipelineProvider({ [testModels.synth]: synth });
  const { llm, logger } = createTestClient(provider);
  return { provider, llm, logger, deps: { llm, db: seed.db } };
};
const synthCalls = (p: ReturnType<typeof pipelineProvider>) =>
  p.requests.filter((r) => r.model === testModels.synth && !r.messages.some((m) => m.role === "system" && m.content.includes("правовое заключение")));

describe("synthesizeReport", () => {
  it("the numbers in the text are exactly the computed ones; the closing sections come from code", async () => {
    const { deps, provider } = setup(faithfulSynth);
    const out = await synthesizeReport(report, deps);
    const a = report.scenarios.find((s) => s.title.includes("более чем"))!;
    const denied = a.outcomes.find((o) => o.label === "denied")!;
    expect(out.text).toContain(pct(denied.share)); // 67%
    expect(out.text).toContain(`${denied.n} из ${a.n}`);
    // the model received the numbers, not raw cards
    expect(synthCalls(provider)[0]!.messages.at(-1)!.content).toContain(`${pct(denied.share)}`);
    expect(out.text).toContain("## Ограничения ответа");
    expect(out.text).toContain("## Чего в базе нет");
    expect(out.text).toContain(`Найдено релевантных дел: ${report.limitations.relevant} из ${report.limitations.checked}`);
    expect(out.report.scenarios.map((s) => s.outcomes.map((o) => o.share))).toEqual(report.scenarios.map((s) => s.outcomes.map((o) => o.share)));
    expect(out.costUsd).toBe(0.002);
  });

  it("removes quotes that fail the string check before the model sees them", async () => {
    const bad = structuredClone(report);
    bad.scenarios[0]!.examples.push({ ...bad.scenarios[0]!.examples[0]!, quote: "Выдуманная цитата, которой нет в решении", offset: 1 });
    const { deps, provider } = setup(faithfulSynth);
    const out = await synthesizeReport(bad, deps);
    expect(out.report.scenarios[0]!.examples.every((e) => !e.quote.startsWith("Выдуманная"))).toBe(true);
    expect(JSON.stringify(synthCalls(provider)[0]!.messages)).not.toContain("Выдуманная");
    expect(out.report.limitations.notes.join(" ")).toMatch(/цитат исключены/);
  });
});

describe("synthesizeVerified (single pass, findings in audit)", () => {
  it("a reply cut off by the length limit is not passed off as complete", async () => {
    const provider = pipelineProvider({ [testModels.synth]: faithfulSynth });
    const complete = provider.complete.bind(provider);
    provider.complete = async (req) => {
      const res = await complete(req);
      return req.model === testModels.synth ? { ...res, finishReason: "length" } : res;
    };
    const { llm } = createTestClient(provider);
    const out = await synthesizeVerified(report, { llm, db: seed.db });
    expect(out.status).toBe("flagged");
    expect(out.verification.critic.issues).toEqual(expect.arrayContaining([expect.objectContaining({ check: "truncated" })]));
    expect(out.text).toMatch(/обрезан/);
  });

  it("a faithful text passes and exposes no internal markers", async () => {
    const { deps, provider } = setup(faithfulSynth);
    const out = await synthesizeVerified(report, deps);
    expect(out.status).toBe("verified");
    expect(synthCalls(provider)).toHaveLength(1);
    expect(out.verification.passed).toBe(true);
    expect(out.text).not.toMatch(/\[C\d+\]|\[\[/);
    expect(out.text).toContain("## Источники");
  });

  it("the model changed a number -> flagged after one synthesis, remark only in verification", async () => {
    const { deps, provider } = setup((req) => faithfulSynth(req).replace(/33%/g, "72%"));
    const out = await synthesizeVerified(report, deps);
    expect(out.status).toBe("flagged");
    expect(synthCalls(provider)).toHaveLength(1);
    expect(out.text).not.toContain("Замечания");
    expect(out.verification.critic.issues.some((issue) => issue.fragment === "72%")).toBe(true);
  });

  it("critic remark does not trigger another synthesis or pollute the answer", async () => {
    const provider = pipelineProvider({
      [testModels.critic]: { issues: [{ check: "sources", severity: "blocker", fragment: null, comment: "утверждение без источника" }] },
    });
    const { llm } = createTestClient(provider);
    const out = await synthesizeVerified(report, { llm, db: seed.db });
    expect(out.status).toBe("flagged");
    expect(synthCalls(provider)).toHaveLength(1);
    expect(out.text).not.toContain("утверждение без источника");
    expect(out.verification.critic.issues.some((issue) => issue.comment === "утверждение без источника")).toBe(true);
  });

  it("an out-of-range claim id is removed from text but flagged in audit", async () => {
    const { deps } = setup(() => "Вывод без подтверждённого источника [C999].");
    const out = await synthesizeVerified(report, deps);
    expect(out.status).toBe("flagged");
    expect(out.text).not.toContain("C999");
    expect(out.verification.critic.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ check: "sources", severity: "blocker", fragment: "[C999]" }),
    ]));
  });
});

describe("answerQuery (PGlite end to end)", () => {
  it("query -> retrieval stub -> analytics -> synthesis -> verify -> stored report that validates against Report", async () => {
    // the query parser uses the 'extract' model
    const withParse = pipelineProvider({
      [testModels.extract]: { features: ["увеличение площади > 10%"], topics: [], provisions: [], period: null, regions: [], instances: [] },
    });
    const { llm } = createTestClient(withParse);
    const [q] = await seed.db.insert(schema.queries).values({ jurisdiction: J, domain: D, text: QUESTION, filters: {} }).returning();
    const { reportId } = await answerQuery(q!.id, {
      llm,
      db: seed.db,
      retrieve: async () => ({
        cases: Object.values(seed.decisions).map((decisionId) => ({ decisionId, score: 1, via: ["fts"], p: 0.9 })),
        stats: { rounds: 2, checked: 30, relevant: 10, lastRoundGain: 0 },
      }),
    });
    const [row] = await seed.db.select().from(schema.reports).where(eq(schema.reports.id, reportId));
    expect(row!.status).toBe("verified");
    const parsed = Report.parse(row!.report);
    expect(parsed.limitations.checked).toBe(30);
    expect(parsed.scenarios.length).toBeGreaterThan(0);
    expect(row!.text).toContain("Ограничения ответа");
    expect(Number(row!.costUsd)).toBeGreaterThan(0);
    const [qrow] = await seed.db.select().from(schema.queries).where(eq(schema.queries.id, q!.id));
    expect((qrow!.parsed as { features: string[] }).features.some((f) => f.includes("10"))).toBe(true);
  });
  it("failed relevance judgements are visible in limitations.notes and verification", async () => {
    const { llm } = createTestClient(
      pipelineProvider({
        [testModels.extract]: { features: [], topics: [], provisions: [], period: null, regions: [], instances: [] },
      }),
    );
    const [q] = await seed.db.insert(schema.queries).values({ jurisdiction: J, domain: D, text: QUESTION, filters: {} }).returning();
    const { reportId } = await answerQuery(q!.id, {
      llm,
      db: seed.db,
      retrieve: async () => ({
        cases: Object.values(seed.decisions).map((decisionId) => ({ decisionId, score: 1, via: ["fts"], p: 0.5 })),
        stats: { rounds: 1, checked: 12, relevant: 12, lastRoundGain: 1, judged: 12, judgeFallbacks: 12 },
      }),
    });
    const [row] = await seed.db.select().from(schema.reports).where(eq(schema.reports.id, reportId));
    const notes = Report.parse(row!.report).limitations.notes.join("\n");
    expect(notes).toContain("Проверка релевантности не выполнена для 12 из 12");
    expect(notes).toContain("фактически не работал");
    expect(row!.verification).toMatchObject({ relevance_judge_fallbacks: 12, relevance_judged: 12 });
  });
});
