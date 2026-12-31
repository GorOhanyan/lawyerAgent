/**
 * «ИИ-совет»: several models from different vendors answer the same question in parallel.
 * Used for outcome labeling (vote), the scenario map (union) and report critique (critique).
 * The final report text is NOT written by the council: it is one model (LLM_SYNTH_MODEL).
 *
 * Every member call goes through LlmClient (timeouts, retries, per-model cost in llm_calls),
 * and all calls of one primitive share a councilId.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CallMeta, LlmClient, RetryPolicy } from "./client";
import { describeSetupError, isSetupError, LlmProviderError } from "./types";

export interface CouncilOptions extends CallMeta {
  /** Council members; defaults to client.models.council (LLM_COUNCIL_MODELS). */
  models?: string[];
  system?: string;
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface MemberCall {
  model: string;
  ok: boolean;
  error?: string;
  /** The member failed for a reason that says nothing about the question (see isProviderUnavailable). */
  unavailable?: boolean;
  /** The member is set up wrong (see isSetupError): what has to be fixed. */
  setup?: string;
  costUsd: number | null;
  latencyMs: number;
}

export interface CouncilCost {
  /** Sum over members (null if no member reported cost). */
  costUsd: number | null;
  costByModel: Record<string, number | null>;
}

/** Network errors, timeouts, rate limits, 5xx and setup problems, as opposed to a bad request or a bad reply. */
export const isProviderUnavailable = (err: unknown): boolean =>
  (err instanceof LlmProviderError && err.retryable) || isSetupError(err);

/** A vote has no verdict because members could not be asked: repeat it later, it is not a dispute. */
export class CouncilUnavailableError extends Error {
  constructor(
    readonly councilId: string,
    readonly members: MemberCall[],
  ) {
    super(
      `council unavailable: ${members
        .filter((m) => m.unavailable)
        .map((m) => `${m.model}: ${m.error}`)
        .join("; ")}`,
    );
    this.name = "CouncilUnavailableError";
  }
}

const setupProblems = (members: MemberCall[]) => members.flatMap((m) => (m.setup ? [m.setup] : [])).join("; ");

/** Members are set up wrong: repeating the vote cannot help until the owner fixes the configuration. */
export class CouncilSetupError extends CouncilUnavailableError {
  constructor(councilId: string, members: MemberCall[]) {
    super(councilId, members);
    this.message = `council setup problem: ${setupProblems(members)}`;
    this.name = "CouncilSetupError";
  }
}

const sumCost = (calls: MemberCall[]): CouncilCost => {
  const costByModel: Record<string, number | null> = {};
  let total: number | null = null;
  for (const c of calls) {
    costByModel[c.model] = c.costUsd;
    if (c.costUsd !== null) total = (total ?? 0) + c.costUsd;
  }
  return { costUsd: total, costByModel };
};

/** Canonical JSON (sorted keys): default identity of a vote / item. */
export function canonicalKey(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as object)
          .sort()
          .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
      );
    }
    if (typeof v === "string") return v.trim().replace(/\s+/g, " ").toLowerCase();
    return v;
  };
  return JSON.stringify(norm(value));
}

async function askAll<S extends z.ZodType>(
  llm: LlmClient,
  prompt: string,
  schema: S,
  schemaName: string,
  purpose: string,
  opts: CouncilOptions,
): Promise<{ councilId: string; results: { call: MemberCall; value?: z.infer<S> }[] }> {
  const models = opts.models ?? llm.models.council;
  if (models.length === 0) throw new Error("council: no models");
  const councilId = opts.councilId ?? randomUUID();
  const results = await Promise.all(
    models.map(async (model) => {
      const started = Date.now();
      try {
        const r = await llm.generateObject({
          role: "council",
          model,
          schema,
          schemaName,
          system: opts.system,
          prompt,
          maxTokens: opts.maxTokens,
          temperature: opts.temperature,
          timeoutMs: opts.timeoutMs,
          retry: opts.retry,
          signal: opts.signal,
          purpose: opts.purpose ?? purpose,
          councilId,
          jurisdiction: opts.jurisdiction,
          domain: opts.domain,
          queryId: opts.queryId,
        });
        return {
          call: { model, ok: true, costUsd: r.costUsd, latencyMs: Date.now() - started },
          value: r.data as z.infer<S>,
        };
      } catch (err) {
        return {
          call: {
            model,
            ok: false,
            error: (err as Error)?.message ?? String(err),
            unavailable: opts.signal?.aborted || isProviderUnavailable(err),
            ...(isSetupError(err) ? { setup: describeSetupError(err, model, "LLM_COUNCIL_MODELS") } : {}),
            costUsd: null,
            latencyMs: Date.now() - started,
          },
        };
      }
    }),
  );
  return { councilId, results };
}

// ===========================================================================
// vote
// ===========================================================================

export interface VoteOptions<T> extends CouncilOptions {
  /** Minimum number of agreeing votes; default: strict majority of members. */
  quorum?: number;
  /** Identity of a vote (e.g. v => v.outcome). Default: canonical JSON of the whole value. */
  key?: (value: T) => string;
}

export interface Vote<T> extends MemberCall {
  value?: T;
  key?: string;
}

export interface VoteResult<T> extends CouncilCost {
  councilId: string;
  /** Majority value if quorum reached, else null. */
  result: T | null;
  reachedQuorum: boolean;
  votes: Vote<T>[];
  /** Share of successful votes that agree with the majority (0..1). */
  agreement: number;
  /** Successful votes that differ from the majority (all successful votes if no quorum). */
  disagreements: Vote<T>[];
  /** Any disagreement, failed member or missing quorum -> send to review_queue. */
  needsReview: boolean;
  /** A member is set up wrong, although the others gave something to review: the caller should not go on. */
  setupProblem?: string;
}

/**
 * Each member answers independently; the majority wins if it reaches the quorum.
 * Throws CouncilUnavailableError if members were unavailable, those who answered do not contradict each
 * other and no explicit quorum is met: there is nothing for a human to review yet.
 * Members that failed last time are asked first, alone: while one of them is set up wrong (CouncilSetupError)
 * nobody else is asked, so repeating the vote costs nothing.
 */
export async function vote<S extends z.ZodType>(
  llm: LlmClient,
  prompt: string,
  schema: S,
  opts: VoteOptions<z.infer<S>> = {},
): Promise<VoteResult<z.infer<S>>> {
  type T = z.infer<S>;
  const key = opts.key ?? canonicalKey;
  const models = opts.models ?? llm.models.council;
  const councilId = opts.councilId ?? randomUUID();
  const ask = async (members: string[]) =>
    (await askAll(llm, prompt, schema, "vote", "council.vote", { ...opts, models: members, councilId })).results;
  const suspects = await llm.failedLast(models);
  const first = suspects.length ? await ask(suspects) : [];
  const early = first.map((r) => r.call);
  if (early.some((c) => c.setup)) throw new CouncilSetupError(councilId, early);
  const rest = models.filter((m) => !suspects.includes(m));
  const answers = [...first, ...(rest.length || !first.length ? await ask(rest) : [])];
  const results = models.map((m) => answers.find((r) => r.call.model === m)!);
  const votes: Vote<T>[] = results.map(({ call, value }) =>
    call.ok ? { ...call, value, key: key(value as T) } : { ...call },
  );
  const ok = votes.filter((v) => v.ok);

  const groups = new Map<string, Vote<T>[]>();
  for (const v of ok) groups.set(v.key!, [...(groups.get(v.key!) ?? []), v]);
  const ranked = [...groups.values()].sort((a, b) => b.length - a.length);
  const top = ranked[0] ?? [];
  const tie = ranked.length > 1 && ranked[1]!.length === top.length;

  const quorum = opts.quorum ?? Math.floor(votes.length / 2) + 1;
  const reachedQuorum = top.length >= quorum && !tie;
  const decided = opts.quorum !== undefined && reachedQuorum;
  const setupProblem = setupProblems(votes);
  if (!decided && groups.size <= 1 && votes.some((v) => v.unavailable)) {
    throw setupProblem ? new CouncilSetupError(councilId, votes) : new CouncilUnavailableError(councilId, votes);
  }
  const majorityKey = reachedQuorum ? top[0]!.key : undefined;
  const disagreements = reachedQuorum ? ok.filter((v) => v.key !== majorityKey) : ok;

  return {
    councilId,
    result: reachedQuorum ? (top[0]!.value as T) : null,
    reachedQuorum,
    votes,
    agreement: ok.length ? top.length / ok.length : 0,
    disagreements,
    needsReview: !reachedQuorum || disagreements.length > 0 || ok.length < votes.length,
    ...(setupProblem ? { setupProblem } : {}),
    ...sumCost(votes),
  };
}

// ===========================================================================
// union
// ===========================================================================

export interface UnionOptions<T> extends CouncilOptions {
  /** Identity for dedup. Default: normalized `title` if present, else canonical JSON. */
  key?: (item: T) => string;
}

export interface UnionItem<T> {
  item: T;
  key: string;
  /** Members that proposed it (support = proposedBy.length). */
  proposedBy: string[];
}

export interface UnionResult<T> extends CouncilCost {
  councilId: string;
  /** Deduplicated union, most supported first, then in first-seen order. Nothing is dropped. */
  items: UnionItem<T>[];
  members: (MemberCall & { count?: number })[];
}

const defaultItemKey = (item: unknown): string =>
  item && typeof item === "object" && typeof (item as { title?: unknown }).title === "string"
    ? canonicalKey((item as { title: string }).title)
    : canonicalKey(item);

/**
 * Each member proposes a list; the result is the deduplicated union (completeness over precision).
 * Throws if every member failed.
 */
export async function union<S extends z.ZodType>(
  llm: LlmClient,
  prompt: string,
  itemSchema: S,
  opts: UnionOptions<z.infer<S>> = {},
): Promise<UnionResult<z.infer<S>>> {
  type T = z.infer<S>;
  const key = opts.key ?? defaultItemKey;
  const schema = z.object({ items: z.array(itemSchema) });
  const { councilId, results } = await askAll(llm, prompt, schema, "proposals", "council.union", opts);
  if (results.every((r) => !r.call.ok)) {
    throw new Error(`council.union: all members failed: ${results.map((r) => `${r.call.model}: ${r.call.error}`).join("; ")}`);
  }
  const byKey = new Map<string, UnionItem<T>>();
  for (const { call, value } of results) {
    if (!call.ok || !value) continue;
    for (const item of (value as { items: T[] }).items) {
      const k = key(item);
      const existing = byKey.get(k);
      if (existing) {
        if (!existing.proposedBy.includes(call.model)) existing.proposedBy.push(call.model);
      } else {
        byKey.set(k, { item, key: k, proposedBy: [call.model] });
      }
    }
  }
  const order = [...byKey.keys()];
  const items = [...byKey.values()].sort(
    (a, b) => b.proposedBy.length - a.proposedBy.length || order.indexOf(a.key) - order.indexOf(b.key),
  );
  const members = results.map(({ call, value }) => ({ ...call, count: value ? (value as { items: T[] }).items.length : undefined }));
  return { councilId, items, members, ...sumCost(members) };
}

// ===========================================================================
// critique
// ===========================================================================

export interface ChecklistItem {
  id: string;
  text: string;
}

export const CritiqueIssueSchema = z.object({
  /** Checklist item id the issue violates ("other" if none). */
  check: z.string(),
  severity: z.enum(["blocker", "major", "minor"]),
  /** Verbatim fragment of the draft the issue refers to (null if global). */
  fragment: z.string().nullable(),
  comment: z.string(),
});
export type CritiqueIssue = z.infer<typeof CritiqueIssueSchema>;

export interface CritiqueResult extends CouncilCost {
  councilId: string;
  issues: (CritiqueIssue & { model: string })[];
  members: (MemberCall & { count?: number })[];
  /** No blocker/major issues and every member answered. */
  passed: boolean;
}

/** Each member reviews the draft against the checklist; issues are concatenated (not deduplicated). */
export async function critique(
  llm: LlmClient,
  draft: string,
  checklist: (string | ChecklistItem)[],
  opts: CouncilOptions = {},
): Promise<CritiqueResult> {
  const items = checklist.map((c, i) => (typeof c === "string" ? { id: `c${i + 1}`, text: c } : c));
  const prompt = [
    "Review the draft strictly against the checklist. Report every violation as an issue.",
    "Quote the offending fragment verbatim. If there are no violations, return an empty list.",
    "",
    "Checklist:",
    ...items.map((c) => `- [${c.id}] ${c.text}`),
    "",
    "Draft:",
    draft,
  ].join("\n");
  const schema = z.object({ issues: z.array(CritiqueIssueSchema) });
  const { councilId, results } = await askAll(llm, prompt, schema, "critique", "council.critique", opts);
  if (results.every((r) => !r.call.ok)) {
    throw new Error(`council.critique: all members failed: ${results.map((r) => `${r.call.model}: ${r.call.error}`).join("; ")}`);
  }
  const issues = results.flatMap(({ call, value }) =>
    call.ok && value ? value.issues.map((i) => ({ ...i, model: call.model })) : [],
  );
  const members = results.map(({ call, value }) => ({ ...call, count: value?.issues.length }));
  return {
    councilId,
    issues,
    members,
    passed: members.every((m) => m.ok) && !issues.some((i) => i.severity !== "minor"),
    ...sumCost(members),
  };
}
