/**
 * LlmClient: the single entry point for every LLM call in lawyerAI.
 * - zod structured output (JSON Schema sent to the provider + zod validation of the reply)
 * - model roles from env (models.ts); explicit `model` overrides for council calls
 * - per-attempt timeout, retries with exponential backoff (transient errors and invalid output)
 * - a reply cut off by the length limit is never taken for a complete one (error or `truncated`)
 * - cost/tokens/latency logged per attempt (llm_calls)
 */
import { z } from "zod";
import { createDefaultLogger, type LlmCallLogger } from "./logging";
import { loadModelConfig, type ModelConfig } from "./models";
import { extractJson, toJsonSchema } from "./schema";
import {
  isSetupError,
  LlmProviderError,
  type ChatMessage,
  type CompletionResult,
  type DecisionProvider,
  type DecisionQuestion,
  type DecisionResult,
  type LlmProvider,
  type LlmRole,
  type ReasoningEffort,
  type Usage,
} from "./types";

export interface CallMeta {
  /** Free-form tag stored in llm_calls.purpose, e.g. "extract.card". */
  purpose?: string;
  councilId?: string;
  jurisdiction?: string;
  domain?: string;
  queryId?: string;
}

export interface RetryPolicy {
  /** Total attempts including the first one. */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface CallOptions extends CallMeta {
  role: LlmRole;
  /** Overrides the role's model (required for role "council"). */
  model?: string;
  system?: string;
  prompt: string | ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  /** Reasoning budget (reasoning models burn max_tokens on hidden thinking; "off"/"low" keeps latency down). */
  reasoning?: ReasoningEffort;
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  signal?: AbortSignal;
}

export interface GenerateObjectOptions<S extends z.ZodType> extends CallOptions {
  schema: S;
  schemaName?: string;
}

export interface CallResult {
  model: string;
  usage: Usage;
  /** Sum over all attempts (null if the provider reported no cost at all). */
  costUsd: number | null;
  attempts: number;
}

export interface GenerateObjectResult<T> extends CallResult {
  data: T;
}

export interface GenerateTextResult extends CallResult {
  text: string;
  /** The reply was cut off by the length limit (finish_reason = "length"): it is incomplete. */
  truncated: boolean;
}

export interface DecideOptions extends CallMeta {
  question: DecisionQuestion;
  content: string;
  context?: string;
  model?: string;
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  signal?: AbortSignal;
}

export interface DecideResult extends DecisionResult {
  costUsd: number | null;
  attempts: number;
}

export interface LlmClientOptions {
  provider: LlmProvider;
  /** If omitted, decisions are answered through `provider` with a structured-output prompt. */
  decisionProvider?: DecisionProvider;
  models: ModelConfig;
  logger?: LlmCallLogger;
  retry?: Partial<RetryPolicy>;
  timeoutMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class LlmOutputError extends Error {
  constructor(
    message: string,
    readonly raw: string,
  ) {
    super(message);
    this.name = "LlmOutputError";
  }
}

/** A structured reply cut off by the length limit. */
export class LlmTruncatedError extends LlmOutputError {
  constructor(raw: string) {
    super("reply was cut off by the output length limit", raw);
    this.name = "LlmTruncatedError";
  }
}

const isTruncated = (r: CompletionResult) => r.finishReason === "length";

const DEFAULT_RETRY: RetryPolicy = { attempts: 3, baseDelayMs: 500, maxDelayMs: 8000 };
const DEFAULT_TIMEOUT_MS = 120_000;

/** Sum of provider costs; null only when neither side reported any. */
export const addCost = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));

export class LlmClient {
  readonly models: ModelConfig;
  private readonly provider: LlmProvider;
  private readonly decisionProvider?: DecisionProvider;
  private readonly logger: LlmCallLogger;
  private readonly retry: RetryPolicy;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Model -> its last call in this process ended with a setup error. */
  private readonly setupFailed = new Map<string, boolean>();

  constructor(opts: LlmClientOptions) {
    this.provider = opts.provider;
    this.decisionProvider = opts.decisionProvider;
    this.models = opts.models;
    this.logger = opts.logger ?? createDefaultLogger();
    this.retry = { ...DEFAULT_RETRY, ...opts.retry };
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  resolveModel(role: LlmRole, override?: string): string {
    if (override) return override;
    if (role === "council") throw new Error('role "council" requires an explicit model (use council.ts)');
    return this.models[role];
  }

  /**
   * The models worth asking before paying anybody else: their last call hit a setup error. A model this process
   * has not called yet is looked up in the call log of earlier processes (any failure counts there).
   */
  async failedLast(models: string[]): Promise<string[]> {
    const unknown = models.filter((m) => !this.setupFailed.has(m));
    const logged = unknown.length ? ((await this.logger.failedLast?.(unknown)) ?? []) : [];
    return models.filter((m) => this.setupFailed.get(m) ?? logged.includes(m));
  }

  /** Structured output validated by `schema`. Invalid output is retried with the validation error as feedback. */
  async generateObject<S extends z.ZodType>(opts: GenerateObjectOptions<S>): Promise<GenerateObjectResult<z.infer<S>>> {
    const spec = toJsonSchema(opts.schema, opts.schemaName);
    const messages = this.buildMessages(opts);
    const res = await this.withRetries(opts, messages, spec, (r) => {
      if (isTruncated(r)) throw new LlmTruncatedError(r.text);
      let json: unknown;
      try {
        json = extractJson(r.text);
      } catch {
        throw new LlmOutputError("reply is not valid JSON", r.text);
      }
      const parsed = opts.schema.safeParse(json);
      if (!parsed.success) {
        throw new LlmOutputError(`reply does not match schema: ${parsed.error.message.slice(0, 1500)}`, r.text);
      }
      return parsed.data as z.infer<S>;
    });
    return { ...res.meta, data: res.value };
  }

  async generateText(opts: CallOptions): Promise<GenerateTextResult> {
    const res = await this.withRetries(opts, this.buildMessages(opts), undefined, (r) => r);
    return { ...res.meta, text: res.value.text, truncated: isTruncated(res.value) };
  }

  /**
   * Streaming text completion: `onDelta` receives pieces as they arrive. Retried only while nothing has been
   * emitted yet (a half-delivered answer cannot be restarted). One llm_calls row per attempt, with cost.
   */
  async streamText(opts: CallOptions, onDelta: (delta: string) => void): Promise<GenerateTextResult> {
    const provider = this.provider;
    if (!provider.stream) throw new Error(`provider "${provider.id}" does not support streaming`);
    const model = this.resolveModel(opts.role, opts.model);
    const policy = { ...this.retry, ...opts.retry };
    const messages = this.buildMessages(opts);
    let cost: number | null = null;
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      let emitted = false;
      try {
        const res = await provider.stream(
          { model, messages, maxTokens: opts.maxTokens, temperature: opts.temperature, reasoning: opts.reasoning, signal: this.attemptSignal(opts) },
          (d) => {
            emitted = true;
            onDelta(d);
          },
        );
        cost = addCost(cost, res.usage.costUsd);
        await this.log(opts, opts.role, provider.id, res.model, attempt, started, res.usage, undefined, res.requestId);
        return { text: res.text, truncated: isTruncated(res), model: res.model, usage: res.usage, costUsd: cost, attempts: attempt };
      } catch (err) {
        await this.log(opts, opts.role, provider.id, model, attempt, started, undefined, err);
        if (emitted || !this.shouldRetry(err, attempt, policy, opts.signal)) throw err;
        await this.sleep(this.backoff(attempt, policy));
      }
    }
  }

  /** Decision model: yes/no with P(yes), or one option with confidence. */
  async decide(opts: DecideOptions): Promise<DecideResult> {
    const model = opts.model ?? this.models.decision;
    if (!this.decisionProvider) return this.decideViaChat(opts, model);
    const policy = { ...this.retry, ...opts.retry };
    let cost: number | null = null;
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      try {
        const r = await this.decisionProvider.decide({
          model,
          question: opts.question,
          content: opts.content,
          context: opts.context,
          signal: this.attemptSignal(opts),
        });
        cost = addCost(cost, r.usage.costUsd);
        await this.log(opts, "decision", this.decisionProvider.id, r.model, attempt, started, r.usage);
        return { ...r, costUsd: cost, attempts: attempt };
      } catch (err) {
        await this.log(opts, "decision", this.decisionProvider.id, model, attempt, started, undefined, err);
        if (!this.shouldRetry(err, attempt, policy, opts.signal)) throw err;
        await this.sleep(this.backoff(attempt, policy));
      }
    }
  }

  // -------------------------------------------------------------------------

  private async decideViaChat(opts: DecideOptions, model: string): Promise<DecideResult> {
    const q = opts.question;
    const values = q.type === "yes_no" ? ["yes", "no"] : q.options.map((o) => o.value);
    const schema = z.object({
      answer: z.enum(values as [string, ...string[]]),
      /** P(yes) for yes_no, confidence of the answer for choice. */
      p: z.number().min(0).max(1),
    });
    const options =
      q.type === "yes_no"
        ? `Answer "yes" (${q.yes ?? "yes"}) or "no" (${q.no ?? "no"}). p = probability that the answer is yes.`
        : `Choose one option:\n${q.options.map((o) => `- ${o.value}${o.description ? `: ${o.description}` : ""}`).join("\n")}\np = your confidence in the chosen option.`;
    const prompt = [
      opts.context ? `Context:\n${opts.context}` : "",
      `Question: ${q.question}`,
      options,
      `Material:\n${opts.content}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const r = await this.generateObject({
      ...opts,
      role: "decision",
      model,
      schema,
      schemaName: "decision",
      system: "You are a precise classifier. Reply with JSON only.",
      prompt,
      temperature: 0,
    });
    return {
      answer: r.data.answer,
      p: r.data.p,
      model: r.model,
      usage: r.usage,
      costUsd: r.costUsd,
      attempts: r.attempts,
    };
  }

  private buildMessages(opts: CallOptions): ChatMessage[] {
    const msgs: ChatMessage[] = [];
    if (opts.system) msgs.push({ role: "system", content: opts.system });
    if (typeof opts.prompt === "string") msgs.push({ role: "user", content: opts.prompt });
    else msgs.push(...opts.prompt);
    return msgs;
  }

  private attemptSignal(opts: { timeoutMs?: number; signal?: AbortSignal }): AbortSignal {
    const t = AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs);
    return opts.signal ? AbortSignal.any([opts.signal, t]) : t;
  }

  private shouldRetry(err: unknown, attempt: number, policy: RetryPolicy, signal?: AbortSignal): boolean {
    if (signal?.aborted || attempt >= policy.attempts) return false;
    if (err instanceof LlmOutputError) return true;
    if (err instanceof LlmProviderError) return err.retryable;
    return false;
  }

  private backoff(attempt: number, policy: RetryPolicy): number {
    const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
    return exp / 2 + Math.random() * (exp / 2);
  }

  private async withRetries<T>(
    opts: CallOptions,
    initial: ChatMessage[],
    jsonSchema: ReturnType<typeof toJsonSchema> | undefined,
    accept: (r: CompletionResult) => T,
  ): Promise<{ value: T; meta: CallResult }> {
    const model = this.resolveModel(opts.role, opts.model);
    const policy = { ...this.retry, ...opts.retry };
    let messages = initial;
    let maxTokens = opts.maxTokens;
    let cost: number | null = null;
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      let res: CompletionResult | undefined;
      try {
        res = await this.provider.complete({
          model,
          messages,
          jsonSchema,
          maxTokens,
          temperature: opts.temperature,
          reasoning: opts.reasoning,
          signal: this.attemptSignal(opts),
        });
        cost = addCost(cost, res.usage.costUsd);
        const value = accept(res);
        await this.log(opts, opts.role, this.provider.id, res.model, attempt, started, res.usage, undefined, res.requestId);
        this.setupFailed.set(model, false);
        return { value, meta: { model: res.model, usage: res.usage, costUsd: cost, attempts: attempt } };
      } catch (err) {
        await this.log(opts, opts.role, this.provider.id, res?.model ?? model, attempt, started, res?.usage, err, res?.requestId);
        if (!this.shouldRetry(err, attempt, policy, opts.signal)) {
          this.setupFailed.set(model, isSetupError(err));
          throw err;
        }
        if (err instanceof LlmTruncatedError) {
          // the same request with more room; feeding the cut reply back would only take space
          if (maxTokens !== undefined) maxTokens *= 2;
        } else if (err instanceof LlmOutputError) {
          messages = [
            ...initial,
            { role: "assistant", content: err.raw },
            { role: "user", content: `Your previous reply was rejected: ${err.message}. Reply again with valid JSON only.` },
          ];
        }
        await this.sleep(this.backoff(attempt, policy));
      }
    }
  }

  private async log(
    meta: CallMeta,
    role: LlmRole,
    provider: string,
    model: string,
    attempt: number,
    started: number,
    usage?: Usage,
    err?: unknown,
    requestId?: string,
  ) {
    await this.logger.log({
      role,
      purpose: meta.purpose,
      provider,
      model,
      councilId: meta.councilId,
      attempt,
      status: err ? "error" : "ok",
      error: err ? ((err as Error).message ?? String(err)) : undefined,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      costUsd: usage?.costUsd ?? null,
      latencyMs: Date.now() - started,
      requestId,
      jurisdiction: meta.jurisdiction,
      domain: meta.domain,
      queryId: meta.queryId,
    });
  }
}

let defaultClient: LlmClient | undefined;

/** Default client from env: OpenRouter + optional Decisions API. Created lazily. */
export async function getLlm(): Promise<LlmClient> {
  if (!defaultClient) {
    const { OpenRouterProvider, OpenRouterDecisionsProvider } = await import("./openrouter");
    const models = loadModelConfig();
    defaultClient = new LlmClient({
      provider: new OpenRouterProvider(),
      decisionProvider: models.decisionsApiUrl ? new OpenRouterDecisionsProvider(models.decisionsApiUrl) : undefined,
      models,
      timeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS),
      retry: { attempts: Number(process.env.LLM_MAX_ATTEMPTS ?? DEFAULT_RETRY.attempts) },
    });
  }
  return defaultClient;
}
