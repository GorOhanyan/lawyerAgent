/**
 * Report synthesis: ONE model (LLM_SYNTH_MODEL) writes a short answer over precomputed claims.
 * Numbers, scenario sections, examples, sources and limitations are rendered by code.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { analyzeQuery, dbOf, parseQuery, type AnalyticsDeps } from "@/core/analytics";
import { schema } from "@/core/db";
import { addCost, getLlm } from "@/core/llm";
import { searchUntilSaturation, type RelevantCase, type SaturationDeps, type SaturationStats } from "@/core/retrieval";
import { QueryFilters, type ParsedQuery, type Report } from "@/core/types";
import { applyQuoteChecks, verifyQuotes, verifyReport, type CriticIssue, type VerificationResult, type VerifyDeps } from "@/core/verify";
import { getRegistry } from "@/plugins/registry";
import { linkClaims, renderClaimSources, renderTail } from "./format";
import { generateOpinion, withOpinion, type OpinionDeps } from "./opinion";

export { linkClaims, renderClaimSources, renderTail, selectScenarioEntries } from "./format";

export type ReportStage = "queued" | "search" | "filter" | "stats" | "synthesis" | "verify" | "done" | "failed";
export type ProgressReporter = (stage: ReportStage) => void | Promise<void>;

export interface SynthesisResult {
  /** Markdown text of the справка. */
  text: string;
  report: Report;
  costUsd: number | null;
  formatIssues: CriticIssue[];
}

export type SynthDeps = VerifyDeps & OpinionDeps & { onProgress?: ProgressReporter };

const TRUNCATED_NOTE = "Ответ модели обрезан по лимиту длины: текст справки может быть неполным.";

const SYSTEM =
  "Ты пишешь только первый абзац аналитической справки для юриста: прямой ответ простым языком в 2–4 предложениях. " +
  "Сначала скажи, что видно по базе и какой общий вывод следует из наиболее представленных сценариев. Не пиши заголовки, списки, цитаты, ограничения и отдельные сценарии. " +
  "Ты НЕ считаешь и НЕ округляешь: числа уже посчитаны кодом. Не добавляй фактов и выводов, которых нет в утверждениях. " +
  "После утверждения с источником ставь его служебный номер [C#]; система заменит номера обычными сносками. Если данных нет — пиши «по базе установить нельзя».";

function buildPrompt(report: Report): string {
  const detailed = new Set(report.scenarios.slice(0, 5).map((s) => s.title));
  const claims = report.claims.filter((claim) => {
    if (claim.sources.some((s) => s.kind === "stat" && s.path.startsWith("uncovered_scenarios"))) return false;
    const title = /^Сценарий «(.+?)»/u.exec(claim.text)?.[1];
    return !title || detailed.has(title);
  });
  return [
    `Вопрос юриста: ${report.query}`,
    "",
    `Всего релевантных дел: ${report.limitations.relevant}; проверено кандидатов: ${report.limitations.checked}.`,
    report.scenarios.length === 0 ? "Релевантных дел не найдено." : `Основные сценарии: ${[...detailed].join("; ")}.`,
    "",
    "Утверждения, которые можно использовать:",
    ...claims.map((claim) => `[C${report.claims.indexOf(claim) + 1}] ${claim.text}`),
  ].join("\n");
}

export function opinionEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !["0", "false", "off", "no"].includes((env.OPINION_ENABLED ?? "true").trim().toLowerCase());
}

function outcomeLabels(report: Report, deps: SynthDeps): Record<string, string> {
  try {
    return Object.fromEntries((deps.registry ?? getRegistry()).domain(report.domain).outcomes.outcomes.map((outcome) => [outcome.code, outcome.label]));
  } catch {
    return {};
  }
}

/** Writes the short answer; all other sections are deterministic. */
export async function synthesizeReport(report: Report, deps: SynthDeps = {}): Promise<SynthesisResult> {
  await deps.onProgress?.("synthesis");
  const clean = applyQuoteChecks(report, await verifyQuotes(report, deps));
  const llm = deps.llm ?? (await getLlm());
  const res = await llm.generateText({
    role: "synth",
    purpose: "synthesis.report",
    jurisdiction: report.jurisdiction,
    domain: report.domain,
    system: SYSTEM,
    prompt: buildPrompt(clean),
    temperature: 0.2,
  });
  const generated = opinionEnabled() ? await generateOpinion(clean, llm, deps) : { opinion: null, costUsd: null, truncated: false };
  const opinionLinked = generated.opinion ? linkClaims(generated.opinion.text, []) : null;
  const withModelOpinion = generated.opinion
    ? withOpinion(clean, { ...generated.opinion, text: opinionLinked?.text || "Мнение модели удалено: текст содержал только служебные ссылки." })
    : clean;
  const linked = linkClaims(res.text, withModelOpinion.claims);
  const sources = renderClaimSources(linked.citations, withModelOpinion.claims);
  const truncated = res.truncated || generated.truncated;
  const { limitations } = withModelOpinion;
  const final = truncated ? { ...withModelOpinion, limitations: { ...limitations, notes: [...limitations.notes, TRUNCATED_NOTE] } } : withModelOpinion;
  const formatIssues: CriticIssue[] = [...linked.invalid, ...(opinionLinked?.invalid ?? [])].map((marker) => ({
    check: "sources",
    severity: "blocker",
    comment: `Ссылка ${marker} не указывает ни на одно утверждение с источником.`,
    model: "code",
    fragment: marker,
  }));
  if (truncated) formatIssues.push({ check: "truncated", severity: "major", comment: TRUNCATED_NOTE, model: "code" });
  return {
    text: `${linked.text}${sources ? `\n\n${sources}` : ""}\n\n${renderTail(final, outcomeLabels(final, deps))}\n`,
    report: final,
    costUsd: addCost(res.costUsd, generated.costUsd),
    formatIssues,
  };
}

export interface VerifiedSynthesis extends SynthesisResult {
  verification: VerificationResult;
  status: "verified" | "flagged";
}

/** Exactly one synthesis pass and one verification pass; findings stay in the audit field. */
export async function synthesizeVerified(report: Report, deps: SynthDeps = {}): Promise<VerifiedSynthesis> {
  const synth = await synthesizeReport(report, deps);
  await deps.onProgress?.("verify");
  const checked = await verifyReport(synth.text, synth.report, deps);
  const issues = [...checked.critic.issues, ...synth.formatIssues];
  const verification: VerificationResult = {
    ...checked,
    critic: { ...checked.critic, issues, passed: checked.critic.passed && issues.length === checked.critic.issues.length },
    passed: checked.passed && synth.formatIssues.length === 0,
  };
  const cost = addCost(synth.costUsd, verification.critic.costUsd ?? null);
  return { ...synth, costUsd: cost, verification, status: verification.passed ? "verified" : "flagged" };
}

export interface AnswerDeps extends AnalyticsDeps, VerifyDeps {
  /** Override retrieval (tests / eval). */
  retrieve?: (q: ParsedQuery) => Promise<{ cases: RelevantCase[]; stats: SaturationStats }>;
  saturation?: SaturationDeps;
  onProgress?: ProgressReporter;
  reportOwner?: string;
}

/** Full pipeline for a query id: parse -> retrieve -> map -> stats -> synth -> verify. Stores the report. */
export async function answerQuery(queryId: string, deps: AnswerDeps = {}): Promise<{ reportId: string }> {
  const db = dbOf(deps);
  const [row] = await db.select().from(schema.queries).where(eq(schema.queries.id, queryId));
  if (!row) throw new Error(`answerQuery: query ${queryId} not found`);
  const filters = QueryFilters.parse({ ...row.filters, jurisdiction: row.jurisdiction, domain: row.domain });

  const q = await parseQuery(row.text, filters, deps);
  await db.update(schema.queries).set({ parsed: q as unknown as Record<string, unknown> }).where(eq(schema.queries.id, queryId));

  await deps.onProgress?.("search");
  const retrieve = deps.retrieve ?? ((x: ParsedQuery) => searchUntilSaturation(x, { ...deps.saturation, onProgress: deps.onProgress }));
  const { cases, stats } = await retrieve(q);
  await deps.onProgress?.("stats");
  const { report } = await analyzeQuery({ q, decisionIds: cases.map((c) => c.decisionId), checked: stats.checked, judgeFallbacks: stats.judgeFallbacks, judged: stats.judged }, deps);
  const out = await synthesizeVerified(report, { ...deps, parsedQuery: q });

  const values = {
    queryId,
    jurisdiction: q.filters.jurisdiction,
    domain: q.filters.domain,
    report: out.report as unknown as Record<string, unknown>,
    text: out.text,
    verification: {
      ...out.verification,
      progress: { stage: "done", updated_at: new Date().toISOString() },
      ...(stats.judgeFallbacks ? { relevance_judge_fallbacks: stats.judgeFallbacks, relevance_judged: stats.judged ?? null } : {}),
    } as unknown as Record<string, unknown>,
    status: out.status,
    costUsd: out.costUsd === null ? null : out.costUsd.toFixed(6),
  };
  const [draft] = await db
    .select({ id: schema.reports.id })
    .from(schema.reports)
    .where(eq(schema.reports.queryId, queryId))
    .orderBy(desc(schema.reports.createdAt))
    .limit(1);
  const [saved] = draft
    ? await db
        .update(schema.reports)
        .set(values)
        .where(
          deps.reportOwner
            ? and(eq(schema.reports.id, draft.id), eq(schema.reports.status, "draft"), sql`${schema.reports.verification} #>> '{progress,owner}' = ${deps.reportOwner}`)
            : eq(schema.reports.id, draft.id),
        )
        .returning({ id: schema.reports.id })
    : await db.insert(schema.reports).values(values).returning({ id: schema.reports.id });
  if (!saved) throw new Error(`answerQuery: report ${draft?.id} lost its execution owner`);
  return { reportId: saved.id };
}
