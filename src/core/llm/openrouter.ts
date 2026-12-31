/**
 * OpenRouter provider (OpenAI-compatible API via the `openai` SDK).
 * Retries are handled by the LlmClient (one llm_calls row per attempt), so the SDK's own retries are off.
 */
import OpenAI from "openai";
import type {
  CompletionRequest,
  CompletionResult,
  DecisionProvider,
  DecisionRequest,
  DecisionResult,
  LlmProvider,
} from "./types";
import { LlmProviderError } from "./types";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export interface OpenRouterOptions {
  apiKey?: string;
  baseURL?: string;
  /** Sent as HTTP-Referer / X-Title for OpenRouter attribution. */
  appUrl?: string;
  appName?: string;
  /** Custom fetch (tests; proxies). Default: global fetch. */
  fetch?: typeof fetch;
}

const isRetryableStatus = (s?: number) => s === undefined || s === 408 || s === 409 || s === 429 || s >= 500;

function toProviderError(err: unknown): LlmProviderError {
  if (err instanceof LlmProviderError) return err;
  if (err instanceof OpenAI.APIError) {
    return new LlmProviderError(err.message, err.status, isRetryableStatus(err.status));
  }
  // Network errors and per-attempt timeouts are retryable; caller aborts are checked by the client.
  return new LlmProviderError((err as Error)?.message ?? String(err), undefined, true);
}

const reasoningParam = (req: CompletionRequest) =>
  req.reasoning ? { reasoning: req.reasoning === "off" ? { enabled: false } : { effort: req.reasoning } } : {};

export class OpenRouterProvider implements LlmProvider {
  readonly id = "openrouter";
  private readonly client: OpenAI;

  constructor(opts: OpenRouterOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set (see .env.example)");
    this.client = new OpenAI({
      apiKey,
      baseURL: opts.baseURL ?? process.env.OPENROUTER_BASE_URL ?? OPENROUTER_BASE_URL,
      maxRetries: 0,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      defaultHeaders: {
        "HTTP-Referer": opts.appUrl ?? process.env.APP_URL ?? "http://localhost:3000",
        "X-Title": opts.appName ?? "lawyerAI",
      },
    });
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    try {
      const body = {
        model: req.model,
        messages: req.messages,
        max_tokens: req.maxTokens,
        temperature: req.temperature,
        ...reasoningParam(req),
        ...(req.jsonSchema
          ? {
              response_format: {
                type: "json_schema" as const,
                json_schema: { name: req.jsonSchema.name, schema: req.jsonSchema.schema, strict: req.jsonSchema.strict ?? true },
              },
            }
          : {}),
        // OpenRouter: include cost accounting in `usage`.
        usage: { include: true },
      };
      const res = await this.client.chat.completions.create(
        body as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
        { signal: req.signal },
      );
      const choice = res.choices[0];
      const usage = res.usage as (OpenAI.CompletionUsage & { cost?: number }) | undefined;
      return {
        text: choice?.message?.content ?? "",
        model: res.model ?? req.model,
        finishReason: choice?.finish_reason ?? null,
        requestId: res.id,
        usage: {
          inputTokens: usage?.prompt_tokens ?? null,
          outputTokens: usage?.completion_tokens ?? null,
          costUsd: typeof usage?.cost === "number" ? usage.cost : null,
        },
      };
    } catch (err) {
      throw toProviderError(err);
    }
  }

  async stream(req: CompletionRequest, onDelta: (delta: string) => void): Promise<CompletionResult> {
    try {
      const body = {
        model: req.model,
        messages: req.messages,
        max_tokens: req.maxTokens,
        temperature: req.temperature,
        ...reasoningParam(req),
        stream: true,
        stream_options: { include_usage: true },
        usage: { include: true },
      };
      const stream = await this.client.chat.completions.create(
        body as OpenAI.Chat.ChatCompletionCreateParamsStreaming,
        { signal: req.signal },
      );
      let text = "";
      let model = req.model;
      let requestId: string | undefined;
      let finishReason: string | null = null;
      let usage: (OpenAI.CompletionUsage & { cost?: number }) | undefined;
      for await (const chunk of stream) {
        model = chunk.model ?? model;
        requestId = chunk.id ?? requestId;
        const choice = chunk.choices?.[0];
        const delta = choice?.delta?.content;
        if (delta) {
          text += delta;
          onDelta(delta);
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (chunk.usage) usage = chunk.usage as typeof usage;
      }
      return {
        text,
        model,
        finishReason,
        requestId,
        usage: {
          inputTokens: usage?.prompt_tokens ?? null,
          outputTokens: usage?.completion_tokens ?? null,
          costUsd: typeof usage?.cost === "number" ? usage.cost : null,
        },
      };
    } catch (err) {
      throw toProviderError(err);
    }
  }
}

/**
 * OpenRouter Decisions API (decision models: yes/no and choice with probabilities).
 * Request shape follows github.com/GorOhanyan/decisions-mcp:
 *   POST {url} { model, questions: { q: { type: "noul"|"choice", instructions, criteria } }, state: {...} }
 *   -> { answers: { q: { noul: p } | { choice, confidence } }, usage: { input_tokens, output_tokens, cost } }
 * The endpoint is alpha; keep this adapter thin and covered by the chat-completions fallback.
 */
export class OpenRouterDecisionsProvider implements DecisionProvider {
  readonly id = "decisions";

  constructor(
    private readonly url: string,
    private readonly apiKey: string = process.env.OPENROUTER_API_KEY ?? "",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set (see .env.example)");
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    const q = req.question;
    const question =
      q.type === "yes_no"
        ? { type: "noul", instructions: q.question, criteria: { true: q.yes ?? "Yes", false: q.no ?? "No" } }
        : {
            type: "choice",
            instructions: q.question,
            criteria: Object.fromEntries(q.options.map((o) => [o.value, o.description ?? o.value])),
          };
    const state: Record<string, string> = { content: req.content };
    if (req.context) state.context = req.context;

    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", "X-Title": "lawyerAI" },
        body: JSON.stringify({ model: req.model, questions: { q: question }, state }),
        signal: req.signal,
      });
    } catch (err) {
      throw toProviderError(err);
    }
    const raw = await res.text();
    if (!res.ok) throw new LlmProviderError(`Decisions API ${res.status}: ${raw.slice(0, 500)}`, res.status, isRetryableStatus(res.status));
    const data = JSON.parse(raw) as {
      model?: string;
      answers?: Record<string, { noul?: number; choice?: string; confidence?: number }>;
      usage?: { input_tokens?: number; output_tokens?: number; cost?: number };
    };
    const a = data.answers?.q;
    if (!a) throw new LlmProviderError("Decisions API: empty answer", res.status, true);
    const usage = {
      inputTokens: data.usage?.input_tokens ?? null,
      outputTokens: data.usage?.output_tokens ?? null,
      costUsd: data.usage?.cost ?? null,
    };
    if (q.type === "yes_no") {
      const p = Number(a.noul) || 0;
      return { answer: p >= 0.5 ? "yes" : "no", p, model: data.model ?? req.model, usage };
    }
    return { answer: String(a.choice ?? ""), p: Number(a.confidence) || 0, model: data.model ?? req.model, usage };
  }
}
