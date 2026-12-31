import { describe, expect, it } from "vitest";
import { createTestClient, MockProvider, testModels } from "./testing";
import { LlmProviderError, type CompletionRequest, type CompletionResult, type LlmProvider } from "./types";

describe("LlmClient.streamText", () => {
  it("streams deltas, returns the full text and logs the call with cost", async () => {
    const { llm, logger } = createTestClient(new MockProvider({ [testModels.synth]: "Привет, это потоковый ответ." }));
    const parts: string[] = [];
    const r = await llm.streamText({ role: "synth", purpose: "t.stream", prompt: "q" }, (d) => parts.push(d));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe("Привет, это потоковый ответ.");
    expect(r.text).toBe("Привет, это потоковый ответ.");
    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({ purpose: "t.stream", status: "ok", costUsd: 0.001 });
  });

  it("retries a retryable failure that happened before the first token", async () => {
    let calls = 0;
    const provider: LlmProvider = {
      id: "flaky",
      complete: async () => {
        throw new Error("unused");
      },
      stream: async (req: CompletionRequest, onDelta): Promise<CompletionResult> => {
        if (++calls === 1) throw new LlmProviderError("503", 503, true);
        onDelta("ok");
        return { text: "ok", model: req.model, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.002 } };
      },
    };
    const { llm, logger } = createTestClient(provider);
    const r = await llm.streamText({ role: "synth", prompt: "q" }, () => {});
    expect(r.text).toBe("ok");
    expect(r.attempts).toBe(2);
    expect(logger.records.map((x) => x.status)).toEqual(["error", "ok"]);
  });

  it("does not restart an answer that has already started", async () => {
    const provider: LlmProvider = {
      id: "cut",
      complete: async () => {
        throw new Error("unused");
      },
      stream: async (_req, onDelta) => {
        onDelta("half");
        throw new LlmProviderError("connection reset", undefined, true);
      },
    };
    const { llm } = createTestClient(provider);
    const parts: string[] = [];
    await expect(llm.streamText({ role: "synth", prompt: "q" }, (d) => parts.push(d))).rejects.toThrow("connection reset");
    expect(parts).toEqual(["half"]);
  });

  it("chat model falls back to the synthesis model", async () => {
    const { chatModel } = await import("./models");
    expect(chatModel(testModels)).toBe(testModels.synth);
    expect(chatModel({ ...testModels, chat: "vendor-x/chat" })).toBe("vendor-x/chat");
  });
});
