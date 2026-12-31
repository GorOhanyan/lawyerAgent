import { describe, expect, it } from "vitest";
import { pipelineProvider } from "@/core/analytics/fixtures";
import { createTestClient } from "@/core/llm/testing";
import { OPINION_DISCLAIMER, type Report } from "@/core/types";
import { CRITIC_CHECKLIST, runCritic } from "./index";

const caseId = crypto.randomUUID();
const report: Report = {
  query: "Как применить норму?",
  jurisdiction: "ru",
  domain: "civil/land",
  scenarios: [{ title: "S", n: 0, outcomes: [], factors: [], examples: [{ case_id: caseId, quote: "дословная цитата из решения", offset: 0 }] }],
  uncovered_scenarios: [{ title: "U", sources: [] }],
  limitations: { checked: 0, relevant: 0, period: { from: null, to: null }, regions: [], instances: [], missing_sources: [], low_data: [], notes: [] },
  claims: [],
  opinion: {
    text: "Осторожный вывод по норме без ссылок на судебные дела.",
    model: "vendor-a/synth",
    provisions: [{ kind: "provision", provision_id: crypto.randomUUID() }],
    disclaimer: OPINION_DISCLAIMER,
  },
};

const textOf = (r: Report) => [
  "### Сценарий «S»",
  "## Ограничения ответа",
  "## Правовое заключение (мнение модели)",
  r.opinion?.text ?? "",
  `Модель: ${r.opinion?.model ?? ""}`,
  r.opinion?.disclaimer ?? "",
].join("\n\n");
const verify = (r: Report) => {
  const { llm } = createTestClient(pipelineProvider());
  return runCritic(textOf(r), r, { llm });
};

describe("opinion verification", () => {
  it("adds signature, case-reference and statistics separation to the checklist", () => {
    expect(CRITIC_CHECKLIST.map((c) => c.id)).toContain("opinion");
  });

  it("accepts a signed opinion with provision sources only", async () => {
    expect((await verify(report)).passed).toBe(true);
  });

  it("rejects an invented case_id and a verbatim case quote", async () => {
    const fake = structuredClone(report);
    fake.opinion!.text = `См. case_id ${crypto.randomUUID()}`;
    const fakeResult = await verify(fake);
    expect(fakeResult.passed).toBe(false);
    expect(fakeResult.issues).toEqual(expect.arrayContaining([expect.objectContaining({ check: "opinion", severity: "blocker" })]));

    const quoted = structuredClone(report);
    quoted.opinion!.text = "дословная цитата из решения";
    const quoteResult = await verify(quoted);
    expect(quoteResult.passed).toBe(false);
    expect(quoteResult.issues.some((i) => i.check === "opinion" && /цитат/i.test(i.comment))).toBe(true);
  });

  // \b and \w of JavaScript know Latin letters only: Cyrillic case references need Unicode boundaries.
  it.each(["Так решено по А40-12345/2022.", "(А40-12345/2022)", "Это следует из дела № 2-15/2022.", "По делу N 33-1/2021 вывод иной."])(
    "rejects a Cyrillic case reference: %s",
    async (text) => {
      const r = structuredClone(report);
      r.opinion!.text = text;
      expect((await verify(r)).issues).toEqual(expect.arrayContaining([expect.objectContaining({ check: "opinion", severity: "blocker" })]));
    },
  );

  it.each(["Отдел № 3 регистрирует право.", "Серия МА40-12345/2022 не дело.", "Уклоn=5 не статистика."])("does not mistake a part of a word: %s", async (text) => {
    const r = structuredClone(report);
    r.opinion!.text = text;
    expect((await verify(r)).issues).toEqual([]);
  });

  it("catches an unsigned opinion even when the LLM critic stays silent", async () => {
    const bad = structuredClone(report);
    bad.opinion = { ...bad.opinion!, model: "", disclaimer: "" } as unknown as Report["opinion"];
    const result = await verify(bad);
    expect(result.passed).toBe(false);
    expect(result.issues.filter((i) => i.check === "opinion").some((i) => /дисклеймер|модел/i.test(i.comment))).toBe(true);
  });

  it("rejects case and stat objects in opinion.provisions", async () => {
    const bad = structuredClone(report);
    bad.opinion!.provisions = [{ kind: "case", case_id: caseId }];
    expect((await verify(bad)).issues.some((i) => i.check === "opinion" && /норм/i.test(i.comment))).toBe(true);
  });
});
