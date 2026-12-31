/** finish_reason = "length": a cut-off reply is never taken for a complete one. */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LlmOutputError } from "./client";
import { createTestClient } from "./testing";
import type { CompletionRequest, CompletionResult, LlmProvider } from "./types";

/** Answers with the given text and finish reason, one entry per call (the last one repeats). */
function scripted(...replies: { text: string; finishReason: string }[]) {
  const requests: CompletionRequest[] = [];
  const answer = async (req: CompletionRequest): Promise<CompletionResult> => {
    const reply = replies[Math.min(requests.length, replies.length - 1)]!;
    requests.push(req);
    return { ...reply, model: req.model, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.001 } };
  };
  const provider: LlmProvider = {
    id: "scripted",
    complete: answer,
    stream: async (req, onDelta) => {
      const res = await answer(req);
      onDelta(res.text);
      return res;
    },
  };
  return { requests, ...createTestClient(provider) };
}

const Schema = z.object({ items: z.array(z.string()) });
const cut = { text: '{"items":["a"]}', finishReason: "length" };
const whole = { text: '{"items":["a","b"]}', finishReason: "stop" };

describe("truncated replies", () => {
  it("structured output: a cut reply is rejected and retried, with a doubled limit", async () => {
    const { llm, requests, logger } = scripted(cut, whole);
    const r = await llm.generateObject({ role: "synth", prompt: "q", schema: Schema, maxTokens: 100 });
    expect(r.data.items).toEqual(["a", "b"]); // the cut reply was valid JSON, yet incomplete
    expect(r.attempts).toBe(2);
    expect(r.costUsd).toBeCloseTo(0.002);
    expect(requests.map((x) => x.maxTokens)).toEqual([100, 200]);
    expect(requests[1]!.messages).toEqual(requests[0]!.messages);
    expect(logger.records.map((x) => x.status)).toEqual(["error", "ok"]);
  });

  it("structured output: still cut after all attempts -> error", async () => {
    const { llm, requests } = scripted(cut);
    const err = await llm.generateObject({ role: "synth", prompt: "q", schema: Schema }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmOutputError);
    expect((err as Error).message).toMatch(/cut off/);
    expect(requests).toHaveLength(3);
  });

  it("text and stream: the result says it was truncated", async () => {
    const half = { text: "половина отве", finishReason: "length" };
    const full = { text: "весь ответ", finishReason: "stop" };
    expect(await scripted(half).llm.generateText({ role: "synth", prompt: "q" })).toMatchObject({ text: half.text, truncated: true });
    expect(await scripted(full).llm.generateText({ role: "synth", prompt: "q" })).toMatchObject({ truncated: false });
    expect(await scripted(half).llm.streamText({ role: "synth", prompt: "q" }, () => {})).toMatchObject({ truncated: true });
    expect(await scripted(full).llm.streamText({ role: "synth", prompt: "q" }, () => {})).toMatchObject({ truncated: false });
  });
});
