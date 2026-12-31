/** Provider-agnostic LLM contracts. Runtime provider: OpenRouter (see openrouter.ts). */

export type LlmRole = "synth" | "extract" | "council" | "critic" | "decision";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface JsonSchemaSpec {
  name: string;
  schema: Record<string, unknown>;
  /** Strict schema enforcement (only when the schema is strict-compatible). */
  strict?: boolean;
}

/** Reasoning budget for reasoning-capable models: "off" disables it, otherwise OpenRouter `reasoning.effort`. */
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high";

export interface CompletionRequest {
  model: string;
  messages: ChatMessage[];
  /** When set, the provider must return JSON matching the schema (structured output). */
  jsonSchema?: JsonSchemaSpec;
  maxTokens?: number;
  temperature?: number;
  reasoning?: ReasoningEffort;
  signal?: AbortSignal;
}

export interface Usage {
  inputTokens: number | null;
  outputTokens: number | null;
  /** USD as reported by the provider (OpenRouter `usage.cost`); null if unknown. */
  costUsd: number | null;
}

export interface CompletionResult {
  text: string;
  /** Model that actually served the request (may differ from requested on routers). */
  model: string;
  usage: Usage;
  requestId?: string;
  finishReason?: string | null;
}

/** Abstract chat-completion provider. Add a direct-API provider by implementing this. */
export interface LlmProvider {
  readonly id: string;
  complete(req: CompletionRequest): Promise<CompletionResult>;
  /**
   * Optional streaming completion: calls `onDelta` with each text piece as it arrives and resolves with the
   * full result (usage/cost come from the last chunk). Providers without it cannot be used with streamText.
   */
  stream?(req: CompletionRequest, onDelta: (delta: string) => void): Promise<CompletionResult>;
}

// ---------------------------------------------------------------------------
// Decision models: cheap yes/no / choice answers with probabilities
// ---------------------------------------------------------------------------

export type DecisionQuestion =
  | { type: "yes_no"; question: string; yes?: string; no?: string }
  | { type: "choice"; question: string; options: { value: string; description?: string }[] };

export interface DecisionRequest {
  model: string;
  question: DecisionQuestion;
  /** The material to judge (decision text, card summary, ...). */
  content: string;
  /** Extra shared context (the lawyer's query, ...). */
  context?: string;
  signal?: AbortSignal;
}

export interface DecisionResult {
  /** "yes" | "no" for yes_no; option value for choice. */
  answer: string;
  /** P(yes) for yes_no; confidence of the chosen option for choice. */
  p: number;
  model: string;
  usage: Usage;
}

export interface DecisionProvider {
  readonly id: string;
  decide(req: DecisionRequest): Promise<DecisionResult>;
}

/** Error with retry hint, thrown by providers. */
export class LlmProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "LlmProviderError";
  }
}

/** Account problems: bad key, no credits, unknown or removed model. Not 403: OpenRouter uses it for a flagged input. */
const SETUP_STATUSES = new Set([401, 402, 404]);

/** A permanent problem of the key, the account or the model id: repeating the call cannot help. */
export const isSetupError = (err: unknown): err is LlmProviderError =>
  err instanceof LlmProviderError &&
  err.status !== undefined &&
  // OpenRouter answers a misspelled model id with 400, not 404
  (SETUP_STATUSES.has(err.status) || (err.status === 400 && /not a valid model/i.test(err.message)));

/** What the owner has to fix, for the log; `modelsVar` is the env variable that names the model. */
export function describeSetupError(err: LlmProviderError, model: string, modelsVar: string): string {
  const hint =
    err.status === 401
      ? `the API key was rejected on model "${model}": check OPENROUTER_API_KEY`
      : err.status === 402
        ? `no credits for model "${model}": top up the provider account`
        : `model "${model}" is not available: check ${modelsVar}`;
  return `${hint} (${err.message})`;
}
