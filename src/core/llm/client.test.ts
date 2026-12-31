import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OpenRouterDecisionsProvider } from "./openrouter";
import { createTestClient, MockProvider, testModels } from "./testing";

describe("LlmClient", () => {
  it("uses the role's model from config", async () => {
    const p = new MockProvider({ [testModels.extract]: { ok: true } });
    const { llm, logger } = createTestClient(p);
    const r = await llm.generateObject({ role: "extract", schema: z.object({ ok: z.boolean() }), prompt: "x", purpose: "t" });
    expect(r.data.ok).toBe(true);
    expect(logger.records[0]).toMatchObject({ role: "extract", model: testModels.extract, purpose: "t", costUsd: 0.001 });
  });

  it("refuses council role without explicit model", async () => {
    const { llm } = createTestClient(new MockProvider({}));
    await expect(llm.generateText({ role: "council", prompt: "x" })).rejects.toThrow(/explicit model/);
  });

  it("decides via chat completions when no Decisions API is configured", async () => {
    const p = new MockProvider({ [testModels.decision]: { answer: "yes", p: 0.83 } });
    const { llm } = createTestClient(p);
    const r = await llm.decide({ question: { type: "yes_no", question: "Relevant?" }, content: "text" });
    expect(r).toMatchObject({ answer: "yes", p: 0.83 });
  });

  it("maps the Decisions API response", async () => {
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.questions.q.type).toBe("noul");
      return new Response(JSON.stringify({ answers: { q: { noul: 0.2 } }, usage: { input_tokens: 5, cost: 0.00001 } }));
    }) as unknown as typeof fetch;
    const dp = new OpenRouterDecisionsProvider("https://example.test/decisions", "key", fetchImpl);
    const { llm, logger } = createTestClient(new MockProvider({}), { decisionProvider: dp });
    const r = await llm.decide({ question: { type: "yes_no", question: "Relevant?" }, content: "text" });
    expect(r).toMatchObject({ answer: "no", p: 0.2, costUsd: 0.00001 });
    expect(logger.records[0]).toMatchObject({ role: "decision", provider: "decisions" });
  });
});
