/** Test helpers: scripted provider for unit tests of anything built on LlmClient. */
import { LlmClient, type LlmClientOptions } from "./client";
import { MemoryLlmCallLogger } from "./logging";
import type { ModelConfig } from "./models";
import type { CompletionRequest, CompletionResult, LlmProvider } from "./types";

export type MockReply = string | object | Error | ((req: CompletionRequest) => string | object | Promise<string | object>);

/** Replies per model: a single reply (repeated) or a queue consumed in order. */
export class MockProvider implements LlmProvider {
  readonly id = "mock";
  readonly requests: CompletionRequest[] = [];
  constructor(
    private readonly replies: Record<string, MockReply | MockReply[]>,
    private readonly costPerCall = 0.001,
  ) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(req);
    const entry = this.replies[req.model];
    if (entry === undefined) throw new Error(`MockProvider: no reply for model ${req.model}`);
    const reply = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
    if (reply instanceof Error) throw reply;
    const value = typeof reply === "function" ? await reply(req) : reply;
    return {
      text: typeof value === "string" ? value : JSON.stringify(value),
      model: req.model,
      usage: { inputTokens: 10, outputTokens: 5, costUsd: this.costPerCall },
    };
  }

  /** Streams the scripted reply in small pieces (as a real provider would). */
  async stream(req: CompletionRequest, onDelta: (delta: string) => void): Promise<CompletionResult> {
    const res = await this.complete(req);
    for (let i = 0; i < res.text.length; i += 12) onDelta(res.text.slice(i, i + 12));
    return res;
  }
}

export const testModels: ModelConfig = {
  synth: "vendor-a/synth",
  extract: "vendor-a/extract",
  council: ["vendor-a/m1", "vendor-b/m2", "vendor-c/m3"],
  critic: "vendor-b/critic",
  decision: "vendor-d/decide",
  decisionsApiUrl: null,
};

export function createTestClient(
  provider: LlmProvider,
  opts: Partial<LlmClientOptions> = {},
): { llm: LlmClient; logger: MemoryLlmCallLogger } {
  const logger = new MemoryLlmCallLogger();
  const llm = new LlmClient({
    provider,
    models: testModels,
    logger,
    sleep: async () => {},
    retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
    ...opts,
  });
  return { llm, logger };
}
