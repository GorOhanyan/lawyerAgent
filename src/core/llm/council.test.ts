import { describe, expect, it } from "vitest";
import { z } from "zod";
import { canonicalKey, CouncilSetupError, CouncilUnavailableError, critique, union, vote } from "./council";
import { createTestClient, MockProvider } from "./testing";
import { LlmProviderError } from "./types";

const Outcome = z.object({ outcome: z.enum(["granted", "denied", "partially_granted"]), confidence: z.number() });
const [M1, M2, M3] = ["vendor-a/m1", "vendor-b/m2", "vendor-c/m3"];

describe("council.vote", () => {
  it("returns the unanimous result without review", async () => {
    const p = new MockProvider({
      [M1]: { outcome: "granted", confidence: 0.9 },
      [M2]: { outcome: "granted", confidence: 0.8 },
      [M3]: { outcome: "granted", confidence: 0.7 },
    });
    const { llm, logger } = createTestClient(p);
    const r = await vote(llm, "label", Outcome, { key: (v) => v.outcome });
    expect(r.result?.outcome).toBe("granted");
    expect(r.reachedQuorum).toBe(true);
    expect(r.agreement).toBe(1);
    expect(r.disagreements).toHaveLength(0);
    expect(r.needsReview).toBe(false);
    expect(r.costUsd).toBeCloseTo(0.003);
    expect(Object.keys(r.costByModel)).toEqual([M1, M2, M3]);
    // all members logged under one councilId
    expect(new Set(logger.records.map((x) => x.councilId)).size).toBe(1);
    expect(logger.records.every((x) => x.role === "council" && x.status === "ok")).toBe(true);
  });

  it("majority wins but a dissent sends the card to review", async () => {
    const p = new MockProvider({
      [M1]: { outcome: "granted", confidence: 0.9 },
      [M2]: { outcome: "denied", confidence: 0.6 },
      [M3]: { outcome: "granted", confidence: 0.7 },
    });
    const { llm } = createTestClient(p);
    const r = await vote(llm, "label", Outcome, { key: (v) => v.outcome });
    expect(r.result?.outcome).toBe("granted");
    expect(r.agreement).toBeCloseTo(2 / 3);
    expect(r.disagreements.map((d) => d.model)).toEqual([M2]);
    expect(r.needsReview).toBe(true);
  });

  it("no quorum on a three-way split", async () => {
    const p = new MockProvider({
      [M1]: { outcome: "granted", confidence: 0.9 },
      [M2]: { outcome: "denied", confidence: 0.6 },
      [M3]: { outcome: "partially_granted", confidence: 0.7 },
    });
    const { llm } = createTestClient(p);
    const r = await vote(llm, "label", Outcome, { key: (v) => v.outcome });
    expect(r.result).toBeNull();
    expect(r.reachedQuorum).toBe(false);
    expect(r.needsReview).toBe(true);
    expect(r.disagreements).toHaveLength(3);
  });

  it("respects an explicit quorum and tolerates a failed member", async () => {
    const p = new MockProvider({
      [M1]: { outcome: "denied", confidence: 0.9 },
      [M2]: new LlmProviderError("bad request", 400, false),
      [M3]: { outcome: "denied", confidence: 0.7 },
    });
    const { llm, logger } = createTestClient(p);
    const r = await vote(llm, "label", Outcome, { key: (v) => v.outcome, quorum: 3 });
    expect(r.reachedQuorum).toBe(false);
    expect(r.votes.find((v) => v.model === M2)?.ok).toBe(false);
    expect(logger.records.filter((x) => x.status === "error")).toHaveLength(1); // 400 is not retried

    const p2 = new MockProvider({
      [M1]: { outcome: "denied", confidence: 0.9 },
      [M2]: new LlmProviderError("bad request", 400, false),
      [M3]: { outcome: "denied", confidence: 0.7 },
    });
    const r2 = await vote(createTestClient(p2).llm, "label", Outcome, { key: (v) => v.outcome });
    expect(r2.result?.outcome).toBe("denied");
    expect(r2.needsReview).toBe(true); // a member failed
  });

  it("does not let a tie win", async () => {
    const p = new MockProvider({
      [M1]: { outcome: "denied", confidence: 0.9 },
      [M2]: { outcome: "granted", confidence: 0.9 },
    });
    const { llm } = createTestClient(p);
    const r = await vote(llm, "label", Outcome, { models: [M1, M2], quorum: 1, key: (v) => v.outcome });
    expect(r.result).toBeNull();
  });

  it("retries transient errors and invalid output, accounting cost per attempt", async () => {
    const p = new MockProvider({
      [M1]: [new LlmProviderError("429", 429, true), { outcome: "granted", confidence: 1 }],
      [M2]: ["not json", { outcome: "granted", confidence: 1 }],
      [M3]: [{ outcome: "maybe" }, { outcome: "granted", confidence: 1 }],
    });
    const { llm, logger } = createTestClient(p);
    const r = await vote(llm, "label", Outcome, { key: (v) => v.outcome });
    expect(r.result?.outcome).toBe("granted");
    expect(r.needsReview).toBe(false);
    expect(logger.records.filter((x) => x.status === "error")).toHaveLength(3);
    // M1: failed request has no cost; M2/M3: invalid replies were paid for
    expect(r.costByModel[M1]).toBeCloseTo(0.001);
    expect(r.costByModel[M2]).toBeCloseTo(0.002);
    // invalid output is fed back to the model on retry
    const retry = p.requests.filter((q) => q.model === M2)[1]!;
    expect(retry.messages.at(-1)?.content).toMatch(/rejected/);
  });

  it("sends a JSON schema to the provider", async () => {
    const p = new MockProvider({ [M1]: { outcome: "granted", confidence: 1 } });
    const { llm } = createTestClient(p);
    await vote(llm, "label", Outcome, { models: [M1] });
    expect(p.requests[0]?.jsonSchema?.schema).toMatchObject({ type: "object" });
    expect(p.requests[0]?.jsonSchema?.strict).toBe(true);
  });

  it("times out a hanging member", async () => {
    const p = new MockProvider({
      [M1]: { outcome: "granted", confidence: 1 },
      [M2]: (req) =>
        new Promise((_, reject) =>
          req.signal?.addEventListener("abort", () => reject(new LlmProviderError("timeout", undefined, true))),
        ),
    });
    const { llm } = createTestClient(p, { retry: { attempts: 1 } });
    const r = await vote(llm, "label", Outcome, { models: [M1, M2], timeoutMs: 20, quorum: 1 });
    expect(r.votes.find((v) => v.model === M2)?.ok).toBe(false);
    expect(r.result?.outcome).toBe("granted");
  });
});

describe("council.vote with a member that is set up wrong", () => {
  const ok = { outcome: "granted", confidence: 0.9 };
  const asked = (p: MockProvider) => p.requests.map((r) => r.model);
  const ask = (llm: Parameters<typeof vote>[0]) => vote(llm, "label", Outcome, { key: (v) => v.outcome });

  it.each([
    [401, "401 No auth credentials found", "OPENROUTER_API_KEY"],
    [402, "402 Insufficient credits", "credits"],
    [404, "404 No endpoints found", "LLM_COUNCIL_MODELS"],
    [400, `400 ${M2} is not a valid model ID`, "LLM_COUNCIL_MODELS"],
  ])("%i: names the culprit and then asks only it until it answers", async (status, message, hint) => {
    const p = new MockProvider({
      [M1]: ok,
      [M2]: [new LlmProviderError(message, status, false), new LlmProviderError(message, status, false), ok],
      [M3]: ok,
    });
    const { llm } = createTestClient(p);
    const err = await ask(llm).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CouncilSetupError);
    expect((err as Error).message).toContain(M2);
    expect((err as Error).message).toContain(hint);

    await expect(ask(llm)).rejects.toThrow(CouncilSetupError);
    expect(asked(p).slice(3)).toEqual([M2]);

    expect((await ask(llm)).needsReview).toBe(false);
    expect(asked(p).slice(4)).toEqual([M2, M1, M3]);
  });

  it("returns a dispute of the others, with the problem attached", async () => {
    const p = new MockProvider({ [M1]: ok, [M2]: new LlmProviderError("404 gone", 404, false), [M3]: { outcome: "denied", confidence: 1 } });
    const r = await ask(createTestClient(p).llm);
    expect(r.needsReview).toBe(true);
    expect(r.setupProblem).toContain(M2);
  });

  it("a temporary failure is not a setup problem and everybody is asked again", async () => {
    const p = new MockProvider({ [M1]: ok, [M2]: new LlmProviderError("503", 503, true), [M3]: ok });
    const { llm } = createTestClient(p, { retry: { attempts: 1 } });
    for (let i = 0; i < 2; i++) {
      const err = await ask(llm).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CouncilUnavailableError);
      expect(err).not.toBeInstanceOf(CouncilSetupError);
    }
    expect(asked(p)).toEqual([M1, M2, M3, M1, M2, M3]);
  });
});

describe("council.union", () => {
  const ScenarioItem = z.object({ title: z.string(), basis: z.string() });

  it("deduplicates by normalized title and ranks by support", async () => {
    const p = new MockProvider({
      [M1]: { items: [{ title: "Увеличение > 10%", basis: "218-ФЗ" }, { title: "Спор со смежником", basis: "x" }] },
      [M2]: { items: [{ title: "  увеличение >   10% ", basis: "other" }] },
      [M3]: { items: [{ title: "Реестровая ошибка", basis: "ст. 61" }, { title: "Увеличение > 10%", basis: "y" }] },
    });
    const { llm } = createTestClient(p);
    const r = await union(llm, "propose", ScenarioItem);
    expect(r.items.map((i) => i.item.title)).toEqual(["Увеличение > 10%", "Спор со смежником", "Реестровая ошибка"]);
    expect(r.items[0]!.proposedBy).toEqual([M1, M2, M3]);
    expect(r.items[2]!.proposedBy).toEqual([M3]); // minority proposal is kept
    expect(r.costUsd).toBeCloseTo(0.003);
  });

  it("keeps working when a member fails, throws when all fail", async () => {
    const ok = new MockProvider({
      [M1]: { items: [{ title: "A", basis: "" }] },
      [M2]: new LlmProviderError("nope", 401, false),
    });
    const r = await union(createTestClient(ok).llm, "p", ScenarioItem, { models: [M1, M2] });
    expect(r.items).toHaveLength(1);
    expect(r.members.find((m) => m.model === M2)?.ok).toBe(false);

    const bad = new MockProvider({ [M1]: new LlmProviderError("nope", 401, false) });
    await expect(union(createTestClient(bad).llm, "p", ScenarioItem, { models: [M1] })).rejects.toThrow(/all members failed/);
  });

  it("supports a custom key", async () => {
    const p = new MockProvider({
      [M1]: { items: [{ title: "A", basis: "same" }] },
      [M2]: { items: [{ title: "B", basis: "same" }] },
    });
    const r = await union(createTestClient(p).llm, "p", ScenarioItem, { models: [M1, M2], key: (i) => i.basis });
    expect(r.items).toHaveLength(1);
  });
});

describe("council.critique", () => {
  it("collects issues from all members and fails on major issues", async () => {
    const p = new MockProvider({
      [M1]: { issues: [] },
      [M2]: { issues: [{ check: "c1", severity: "major", fragment: "70% дел", comment: "нет источника" }] },
      [M3]: { issues: [{ check: "c2", severity: "minor", fragment: null, comment: "стиль" }] },
    });
    const { llm } = createTestClient(p);
    const r = await critique(llm, "черновик: 70% дел", ["Нет утверждений без источника", { id: "c2", text: "Стиль" }]);
    expect(r.issues).toHaveLength(2);
    expect(r.issues[0]).toMatchObject({ model: M2, severity: "major" });
    expect(r.passed).toBe(false);
    expect(p.requests[0]!.messages.at(-1)!.content).toContain("[c1] Нет утверждений без источника");
  });

  it("passes with only minor issues; does not pass if a member failed", async () => {
    const p = new MockProvider({
      [M1]: { issues: [{ check: "c1", severity: "minor", fragment: null, comment: "x" }] },
      [M2]: { issues: [] },
    });
    expect((await critique(createTestClient(p).llm, "d", ["c"], { models: [M1, M2] })).passed).toBe(true);

    const p2 = new MockProvider({ [M1]: { issues: [] }, [M2]: new LlmProviderError("x", 400) });
    expect((await critique(createTestClient(p2).llm, "d", ["c"], { models: [M1, M2] })).passed).toBe(false);
  });
});

describe("canonicalKey", () => {
  it("ignores key order, case and whitespace", () => {
    expect(canonicalKey({ b: " X  y", a: 1 })).toBe(canonicalKey({ a: 1, b: "x y" }));
  });
});
