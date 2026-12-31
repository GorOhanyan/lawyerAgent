/**
 * Model configuration. Model ids come ONLY from env (OpenRouter ids, "vendor/model").
 * Nothing in the code hardcodes a model id.
 */
import { z } from "zod";

export type Env = Record<string, string | undefined>;

const list = (s: string | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

export interface ModelConfig {
  /** Final report text. One model. */
  synth: string;
  /** Card extraction (bulk, cheap). */
  extract: string;
  /** "ИИ-совет": outcome votes, scenario map, critique. 1+ models; 3+ different vendors recommended. */
  council: string[];
  /** Critic model. A different vendor than synth is recommended (warned, not enforced). */
  critic: string;
  /** Decision model for relevance yes/no and choice. */
  decision: string;
  /** Quick chat answers (LLM_CHAT_MODEL); falls back to `synth` when unset. */
  chat?: string;
  /** Optional OpenRouter Decisions API endpoint; if unset, decisions go through chat completions. */
  decisionsApiUrl: string | null;
}

export const vendorOf = (model: string) => model.split("/")[0] ?? model;

const ModelId = z.string().regex(/^[\w.-]+\/[\w.:@-]+$/, 'expected OpenRouter id "vendor/model"');

export const ModelConfigSchema = z
  .object({
    synth: ModelId,
    extract: ModelId,
    council: z.array(ModelId).min(1, "LLM_COUNCIL_MODELS needs at least 1 model"),
    critic: ModelId,
    decision: ModelId,
    chat: ModelId.optional(),
    decisionsApiUrl: z.string().url().nullable(),
  })
  .superRefine((c, ctx) => {
    const vendors = new Set(c.council.map(vendorOf));
    if (vendors.size !== c.council.length) {
      ctx.addIssue({ code: "custom", path: ["council"], message: "LLM_COUNCIL_MODELS must come from different vendors" });
    }
  });

export function loadModelConfig(env: Env = process.env): ModelConfig {
  const parsed = ModelConfigSchema.safeParse({
    synth: env.LLM_SYNTH_MODEL,
    extract: env.LLM_EXTRACT_MODEL,
    council: list(env.LLM_COUNCIL_MODELS),
    critic: env.LLM_CRITIC_MODEL,
    decision: env.LLM_DECISION_MODEL,
    chat: env.LLM_CHAT_MODEL || undefined,
    decisionsApiUrl: env.DECISIONS_API || null,
  });
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; ");
    throw new Error(`Invalid LLM model config (see .env.example): ${msg}`);
  }
  if (parsed.data.council.length < 3) {
    console.warn(`[models] LLM_COUNCIL_MODELS has ${parsed.data.council.length} model(s); the "ИИ-совет" design expects 3+ models from different vendors`);
  }
  if (vendorOf(parsed.data.critic) === vendorOf(parsed.data.synth)) {
    console.warn(`[models] LLM_CRITIC_MODEL is from the same vendor as LLM_SYNTH_MODEL; cross-vendor critique is recommended`);
  }
  return parsed.data;
}

/** Model id for a single-model role. */
export function modelFor(cfg: ModelConfig, role: "synth" | "extract" | "critic" | "decision"): string {
  return cfg[role];
}

/** Model of the quick chat answer: LLM_CHAT_MODEL, else the synthesis model. */
export const chatModel = (cfg: ModelConfig): string => cfg.chat ?? cfg.synth;
