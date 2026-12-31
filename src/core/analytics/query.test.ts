import { describe, expect, it } from "vitest";
import { createTestClient, MockProvider, testModels } from "@/core/llm/testing";
import { baselineFeatures, parseQuery } from "./index";
import { D, J, QUESTION } from "./fixtures";

describe("baselineFeatures", () => {
  it("extracts numeric scenario features and norm references", () => {
    const b = baselineFeatures("Можно ли уточнить границы, если площадь увеличивается более чем на 10%, п. 32 ч. 1 ст. 26 218-ФЗ, и по ст. 222 ГК РФ?");
    expect(b.features.join("|")).toMatch(/10\s*%/);
    expect(b.provisions).toEqual(expect.arrayContaining([expect.stringContaining("ст. 26 218-ФЗ"), expect.stringContaining("ст. 222 ГК РФ")]));
  });
});

describe("baselineFeatures: hyphenated articles", () => {
  it("keeps the number whole", () => {
    expect(baselineFeatures("Что говорит ч. 2 ст. 123.16-1 ГК РФ?").provisions).toEqual(["ч. 2 ст. 123.16-1 ГК РФ"]);
  });
});

describe("baselineFeatures: Cyrillic word endings", () => {
  it("keeps the whole word after the number and before it", () => {
    expect(baselineFeatures("увеличение более 10 процентов площади").features).toEqual(["более 10 процентов площади"]);
    expect(baselineFeatures("неустойка, превышающая 5% от цены договора").features).toEqual(["превышающая 5% от цены"]);
  });
});

describe("parseQuery", () => {
  const llmReply = {
    features: ["увеличение площади более чем на 10%", "смежный землепользователь не согласен"],
    topics: ["boundaries", "no.such.topic"],
    provisions: ["п. 32 ч. 1 ст. 26 218-ФЗ"],
    period: { from: "2020-01-01", to: null },
    regions: ["Москва"],
    instances: ["appeal"],
  };

  it("merges model output with the regex baseline; explicit filters win", async () => {
    const { llm } = createTestClient(new MockProvider({ [testModels.extract]: llmReply }));
    const q = await parseQuery(QUESTION, { jurisdiction: J, domain: D, regions: ["Тверь"] }, { llm });
    expect(q.text).toBe(QUESTION);
    expect(q.features).toEqual(expect.arrayContaining(["увеличение площади более чем на 10%", "смежный землепользователь не согласен"]));
    expect(q.features.some((f) => /10\s*%/.test(f))).toBe(true);
    expect(q.provisions).toContain("п. 32 ч. 1 ст. 26 218-ФЗ");
    expect(q.filters.regions).toEqual(["Тверь"]); // explicit filter beats the model
    expect(q.filters.period).toEqual({ from: "2020-01-01", to: null }); // taken from the text
    expect(q.filters.instances).toEqual(["appeal"]);
    expect(q.topics).not.toContain("no.such.topic"); // topics are validated against the taxonomy
  });

  it("falls back to the baseline when the model fails", async () => {
    const { llm } = createTestClient(new MockProvider({ [testModels.extract]: new Error("down") }), { retry: { attempts: 1 } });
    const q = await parseQuery(QUESTION, { jurisdiction: J, domain: D }, { llm });
    expect(q.features.some((f) => /10\s*%/.test(f))).toBe(true);
    expect(q.provisions.some((p) => p.includes("ст. 26"))).toBe(true);
    expect(q.filters).toEqual({ jurisdiction: J, domain: D });
  });
});
