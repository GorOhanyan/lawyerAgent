import { inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "@/core/db";
import { getLlm } from "@/core/llm";
import type { ParsedQuery } from "@/core/types";
import type { Candidate, RelevantCase, RetrievalDb } from "./types";

/** Returns P(decision is relevant to the question). */
export type RelevanceJudge = (q: ParsedQuery, content: string, candidate: Candidate) => Promise<number>;

export interface RelevanceDeps {
  db?: RetrievalDb;
  judge?: RelevanceJudge;
  /** Defaults to env RELEVANCE_THRESHOLD (0.5). */
  threshold?: number;
  /** Max candidates judged per call, best score first (env RELEVANCE_MAX_CANDIDATES, default 40). */
  maxCandidates?: number;
  concurrency?: number;
  /** Filled by filterRelevant: how many candidates were judged and how many judgements failed (kept at threshold). */
  stats?: JudgeStats;
  log?: (msg: string) => void;
}

/** Counters of the relevance judge; a non-zero `fallbacks` means the filter was partly (or fully) bypassed. */
export interface JudgeStats {
  judged: number;
  fallbacks: number;
}

const HEAD = 1500;
const TAIL = 1500;

export const relevanceThreshold = (env: Record<string, string | undefined> = process.env) => envNum(env.RELEVANCE_THRESHOLD, 0.5);
export const saturationMinGain = (env: Record<string, string | undefined> = process.env) => envNum(env.SATURATION_MIN_GAIN, 0.03);

export function envNum(v: string | undefined, dflt: number): number {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/** Default judge: one cheap yes/no call per candidate through LlmClient.decide() (llm_calls logged). */
export function llmJudge(): RelevanceJudge {
  return async (q, content) => {
    const llm = await getLlm();
    const r = await llm.decide({
      purpose: "retrieval.relevance",
      jurisdiction: q.filters.jurisdiction,
      domain: q.filters.domain,
      question: {
        type: "yes_no",
        question:
          "Does this court decision concern the same legal question as the lawyer's query (same kind of dispute and issue, even if the outcome differs)?",
      },
      context: `Lawyer's query: ${q.text}${q.features.length ? `\nKey features: ${q.features.join("; ")}` : ""}`,
      content,
    });
    return r.answer === "yes" ? Math.max(r.p, 0.5) : Math.min(r.p, 0.5);
  };
}

/** Beginning (parties, claims) + end (operative part) of the decision, or the snippet if text is short. */
export function judgeContent(text: string, snippet?: string): string {
  if (text.length <= HEAD + TAIL) return text;
  const parts = [text.slice(0, HEAD), "[...]"];
  if (snippet) parts.push(snippet, "[...]");
  parts.push(text.slice(-TAIL));
  return parts.join("\n");
}

/** "Is this decision about <question>?" via the decision model; keeps p >= RELEVANCE_THRESHOLD. */
export async function filterRelevant(
  q: ParsedQuery,
  candidates: Candidate[],
  deps: RelevanceDeps = {},
): Promise<RelevantCase[]> {
  const threshold = deps.threshold ?? relevanceThreshold();
  const max = deps.maxCandidates ?? envNum(process.env.RELEVANCE_MAX_CANDIDATES, 40);
  const judge = deps.judge ?? llmJudge();
  const log = deps.log ?? (() => {});
  const top = [...candidates].sort((a, b) => b.score - a.score).slice(0, max);
  if (top.length === 0) return [];
  const db = deps.db ?? (getDb() as unknown as RetrievalDb);
  const texts = new Map(
    (
      await db
        .select({ id: schema.decisions.id, text: schema.decisions.text })
        .from(schema.decisions)
        .where(
          inArray(
            schema.decisions.id,
            top.map((c) => c.decisionId),
          ),
        )
    ).map((r) => [r.id, r.text]),
  );

  const results: (RelevantCase | null)[] = new Array(top.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < top.length) {
      const i = next++;
      const c = top[i]!;
      const text = texts.get(c.decisionId);
      if (text === undefined) continue;
      let p: number;
      if (deps.stats) deps.stats.judged++;
      try {
        p = z.number().min(0).max(1).parse(await judge(q, judgeContent(text, c.snippet?.text), c));
      } catch (err) {
        // Completeness over precision: a failed judgement must not silently drop a case.
        p = threshold;
        if (deps.stats) deps.stats.fallbacks++;
        log(`relevance judge failed for ${c.decisionId}, keeping at threshold: ${String(err)}`);
      }
      if (p >= threshold) results[i] = { ...c, p };
    }
  };
  const concurrency = Math.max(1, deps.concurrency ?? envNum(process.env.RELEVANCE_CONCURRENCY, 20));
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results.filter((r): r is RelevantCase => r !== null);
}
