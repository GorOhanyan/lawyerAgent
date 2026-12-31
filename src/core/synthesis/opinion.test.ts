import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeQuery } from "@/core/analytics";
import { faithfulSynth, parsedQuery, pipelineProvider, seedCards, T_C, type Seed } from "@/core/analytics/fixtures";
import { schema } from "@/core/db";
import { resolveProvision } from "@/core/ingest/legislation";
import { createTestClient, testModels } from "@/core/llm/testing";
import { OPINION_DISCLAIMER, Report } from "@/core/types";
import { synthesizeReport } from "./index";

let seed: Seed;
let report: Report;
beforeAll(async () => {
  seed = await seedCards();
  const { llm } = createTestClient(pipelineProvider());
  report = (await analyzeQuery({ q: parsedQuery(), decisionIds: Object.values(seed.decisions) }, { llm, db: seed.db })).report;
});
afterAll(() => seed.close());

const isOpinionRequest = (req: { messages: { role: string; content: string }[] }) =>
  req.messages.some((m) => m.role === "system" && m.content.includes("правовое заключение"));
const synth = (req: { messages: { role: string; content: string }[] }) =>
  isOpinionRequest(req) ? "По смыслу действующей нормы возможен осторожный вывод; окончательная оценка зависит от доказательств." : faithfulSynth(req);
const setup = () => {
  const provider = pipelineProvider({ [testModels.synth]: synth });
  const { llm } = createTestClient(provider);
  return { provider, deps: { llm, db: seed.db } };
};

describe("Report.opinion", () => {
  it("is a separate synth call with the question, uncovered scenarios and the current provision revision", async () => {
    const [act] = await seed.db.insert(schema.acts).values({
      jurisdiction: "ru", domain: "civil/land", externalId: "218-ФЗ", kind: "law", title: "О государственной регистрации недвижимости", number: "218-ФЗ",
    }).returning();
    const base = { actId: act!.id, jurisdiction: "ru", path: "art:26/part:1/item:32", label: "п. 32 ч. 1 ст. 26", contentHash: "opinion-test", ftsConfig: "russian" };
    await seed.db.insert(schema.provisions).values([
      { ...base, text: "Устаревшая редакция", validFrom: "2000-01-01", validTo: "2020-01-01" },
      { ...base, text: "Действующая редакция нормы о границах", validFrom: "2020-01-01", validTo: null },
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const resolved = await resolveProvision({ jurisdiction: "ru", actId: act!.id, path: base.path, date: today }, { db: seed.db });
    const { provider, deps } = setup();
    const out = await synthesizeReport(report, { ...deps, parsedQuery: { ...parsedQuery(), provisions: ["п. 32 ч. 1 ст. 26 218-ФЗ"] } });

    expect(out.report.opinion).toMatchObject({
      text: expect.stringContaining("осторожный вывод"),
      model: testModels.synth,
      provisions: [{ kind: "provision", provision_id: resolved!.provisionId }],
      disclaimer: OPINION_DISCLAIMER,
    });
    expect(out.text).toContain("## Правовое заключение (мнение модели)");
    expect(out.text).toContain(OPINION_DISCLAIMER);
    expect(out.text).toContain(`Модель: ${testModels.synth}`);
    expect(out.report.limitations.notes.join(" ")).toContain(OPINION_DISCLAIMER);

    const calls = provider.requests.filter((r) => r.model === testModels.synth);
    expect(calls).toHaveLength(2);
    const opinionPrompt = calls.find(isOpinionRequest)!.messages.at(-1)!.content;
    expect(opinionPrompt).toContain(report.query);
    expect(opinionPrompt).toContain(T_C);
    expect(opinionPrompt).toContain("Действующая редакция нормы о границах");
    expect(opinionPrompt).not.toContain("Устаревшая редакция");
    expect(opinionPrompt).not.toContain("[C1]");
    expect(opinionPrompt).not.toContain("67%");

    const legacy = { ...out.report };
    delete legacy.opinion;
    expect(Report.safeParse(legacy).success).toBe(true);
  });

  it("keeps an opinion about uncovered scenarios and honest limitations when the sample is empty", async () => {
    const { llm } = createTestClient(pipelineProvider());
    const empty = (await analyzeQuery({ q: parsedQuery(), decisionIds: [] }, { llm, db: seed.db })).report;
    const { provider, deps } = setup();
    const out = await synthesizeReport(empty, deps);

    expect(out.report.limitations).toMatchObject({ checked: 0, relevant: 0 });
    expect(out.report.limitations.notes.join(" ")).toContain("По базе установить нельзя");
    expect(out.report.uncovered_scenarios.map((s) => s.title)).toContain(T_C);
    expect(out.report.opinion?.text).toContain("осторожный вывод");
    const opinionPrompt = provider.requests.find(isOpinionRequest)!.messages.at(-1)!.content;
    expect(opinionPrompt).toContain(T_C);
  });

  it("OPINION_ENABLED=false skips the opinion call and section", async () => {
    process.env.OPINION_ENABLED = "false";
    try {
      const { provider, deps } = setup();
      const out = await synthesizeReport(report, deps);
      expect(out.report.opinion).toBeUndefined();
      expect(out.text).not.toContain("Правовое заключение");
      expect(provider.requests.filter(isOpinionRequest)).toHaveLength(0);
    } finally {
      delete process.env.OPINION_ENABLED;
    }
  });
});
