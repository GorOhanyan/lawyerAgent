/** Per-attempt accounting of LLM calls (cost, tokens, latency) -> table llm_calls. */
import type { Env } from "./models";
import type { LlmRole } from "./types";

export interface LlmCallRecord {
  role: LlmRole;
  purpose?: string;
  provider: string;
  model: string;
  councilId?: string;
  attempt: number;
  status: "ok" | "error";
  error?: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  requestId?: string;
  jurisdiction?: string;
  domain?: string;
  queryId?: string;
}

export interface LlmCallLogger {
  log(rec: LlmCallRecord): Promise<void>;
  /** Which of the models failed at their last logged call. Optional: a log that cannot be read back omits it. */
  failedLast?(models: string[]): Promise<string[]>;
}

export const noopLogger: LlmCallLogger = { log: async () => {} };

export class MemoryLlmCallLogger implements LlmCallLogger {
  readonly records: LlmCallRecord[] = [];
  async log(rec: LlmCallRecord) {
    this.records.push(rec);
  }
  async failedLast(models: string[]) {
    return models.filter((model) => this.records.findLast((r) => r.model === model)?.status === "error");
  }
  totalCost(): number {
    return this.records.reduce((s, r) => s + (r.costUsd ?? 0), 0);
  }
}

export class ConsoleLlmCallLogger implements LlmCallLogger {
  async log(rec: LlmCallRecord) {
    console.log(JSON.stringify({ msg: "llm_call", ...rec }));
  }
}

/** Writes to llm_calls. Logging failures never fail the LLM call. */
export class DbLlmCallLogger implements LlmCallLogger {
  async log(rec: LlmCallRecord) {
    try {
      const [{ getDb }, { llmCalls }] = await Promise.all([import("@/core/db"), import("@/core/db/schema")]);
      await getDb()
        .insert(llmCalls)
        .values({
          ...rec,
          costUsd: rec.costUsd === null ? null : rec.costUsd.toFixed(6),
          error: rec.error?.slice(0, 2000),
        });
    } catch (err) {
      console.error("llm_calls insert failed:", (err as Error).message);
    }
  }
  async failedLast(models: string[]) {
    try {
      const [{ getDb }, { llmCalls }, { desc, eq }] = await Promise.all([
        import("@/core/db"),
        import("@/core/db/schema"),
        import("drizzle-orm"),
      ]);
      const last = await Promise.all(
        models.map((model) =>
          getDb().select({ status: llmCalls.status }).from(llmCalls).where(eq(llmCalls.model, model)).orderBy(desc(llmCalls.createdAt)).limit(1),
        ),
      );
      return models.filter((_, i) => last[i]![0]?.status === "error");
    } catch (err) {
      console.error("llm_calls read failed:", (err as Error).message);
      return [];
    }
  }
}

export function createDefaultLogger(env: Env = process.env): LlmCallLogger {
  if (env.LLM_LOG === "console") return new ConsoleLlmCallLogger();
  if (env.LLM_LOG === "off") return noopLogger;
  return env.DATABASE_URL ? new DbLlmCallLogger() : new ConsoleLlmCallLogger();
}
