/**
 * `pnpm eval`: runs the golden set (eval/golden/) and writes eval/reports/<timestamp>.json + .md.
 *
 * The harness is a set of stage interfaces (eval/types.ts). The pipeline modules are plugged in through
 * `EvalStages`. A metric that could not be measured is null (never NaN) and carries the reason:
 * no golden data, stage not connected or not implemented, stage failed, nothing to measure.
 * Metrics are aggregated separately per golden status.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { loadEnv } from "@/core/env";
import {
  GoldenItem,
  METRIC_NAMES,
  ReferenceStats,
  type EvalItemResult,
  type EvalMetrics,
  type EvalReport,
  type EvalStages,
  type GoldenStatus,
  type MetricName,
  type StageName,
  type StageStatus,
  type StatusAggregate,
  type SynthesisResult,
} from "./types";

// ---------------------------------------------------------------------------
// Golden loader
// ---------------------------------------------------------------------------

const Str = z.string().min(1);
const NullableStr = Str.nullable().optional();

const RawQuestion = z
  .object({
    id: z.string().regex(/^(land|housing|consumer)-\d{3}$/, "id must look like land-001"),
    domain: Str,
    status: z.enum(["draft", "lawyer_reviewed"]),
    title: Str,
    query: Str,
    tags: z.array(Str).optional(),
    applicable_provisions: z
      .array(
        z.object({
          act: Str,
          article: NullableStr,
          part: NullableStr,
          need_check: z.boolean().optional(),
        }),
      )
      .min(1),
    supreme_court_positions: z.array(z.object({ title: Str, need_check: z.boolean().optional() })),
    expected_scenarios: z
      .array(
        z.object({
          id: z.string().regex(/^s\d+$/),
          title: Str,
          key_factors: z.array(Str).default([]),
          need_check: z.boolean().optional(),
        }),
      )
      .min(2),
    must_mention: z.array(Str).optional(),
    known_pitfalls: z.array(Str).optional(),
    reference_stats: ReferenceStats.nullable().optional(),
    review: z.object({ reviewed_by: Str, reviewed_at: Str }).partial().optional(),
    // optional eval-only labels (not in golden files yet)
    relevant_case_ids: z.array(Str).optional(),
    case_outcomes: z.record(z.string(), Str).optional(),
  })
  .passthrough();

const RawFile = z
  .object({
    jurisdiction: Str,
    domain: Str,
    questions: z.array(z.unknown()).min(1),
  })
  .passthrough();

function provisionLabel(p: { act: string; article?: string | null; part?: string | null }): string {
  return [p.act, p.article ? `ст. ${p.article}` : null, p.part ?? null].filter(Boolean).join(", ");
}

function formatIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

/**
 * Loads and validates every `*.yaml` / `*.yml` file in `dir`. Errors name the file and the question id.
 * Structural validation only; semantic checks (dates, numbering) stay in eval/golden/validate.mjs.
 */
export async function loadGolden(dir = "eval/golden"): Promise<GoldenItem[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/.test(n)).sort();
  } catch (err) {
    throw new Error(`Golden dir "${dir}" is not readable: ${(err as Error).message}`);
  }
  if (names.length === 0) throw new Error(`Golden dir "${dir}" has no *.yaml files`);

  const items: GoldenItem[] = [];
  const seen = new Map<string, string>();
  for (const name of names) {
    const file = path.join(dir, name);
    let doc: unknown;
    try {
      doc = parseYaml(await readFile(file, "utf8"));
    } catch (err) {
      throw new Error(`Golden file ${name}: YAML parse error: ${(err as Error).message}`);
    }
    const head = RawFile.safeParse(doc);
    if (!head.success) throw new Error(`Golden file ${name}: ${formatIssues(head.error)}`);

    for (const [idx, rawQ] of head.data.questions.entries()) {
      const hint = (rawQ as { id?: unknown } | null)?.id;
      const label = typeof hint === "string" ? hint : `#${idx + 1}`;
      const parsed = RawQuestion.safeParse(rawQ);
      if (!parsed.success) throw new Error(`Golden question ${label} (${name}): ${formatIssues(parsed.error)}`);
      const q = parsed.data;
      if (q.domain !== head.data.domain) {
        throw new Error(`Golden question ${q.id} (${name}): domain "${q.domain}" differs from file domain "${head.data.domain}"`);
      }
      if (q.status === "lawyer_reviewed" && !(q.review?.reviewed_by && q.review?.reviewed_at)) {
        throw new Error(`Golden question ${q.id} (${name}): status lawyer_reviewed requires review.reviewed_by and review.reviewed_at`);
      }
      const prev = seen.get(q.id);
      if (prev) throw new Error(`Golden question ${q.id} (${name}): duplicate id, first seen in ${prev}`);
      seen.set(q.id, name);

      const needCheck = [...q.applicable_provisions, ...q.supreme_court_positions, ...q.expected_scenarios].filter(
        (x) => x.need_check === true,
      ).length;
      const factors = [...new Set(q.expected_scenarios.flatMap((s) => s.key_factors))];
      items.push(
        GoldenItem.parse({
          id: q.id,
          jurisdiction: head.data.jurisdiction,
          domain: q.domain,
          question: q.query,
          status: q.status,
          title: q.title,
          tags: q.tags,
          mustMention: q.must_mention,
          knownPitfalls: q.known_pitfalls,
          referenceStats: q.reference_stats ?? null,
          needCheck,
          sourceFile: name,
          expected: {
            provisions: q.applicable_provisions.map(provisionLabel),
            positions: q.supreme_court_positions.map((p) => p.title),
            scenarios: q.expected_scenarios.map((s) => ({ id: s.id, title: s.title, factors: s.key_factors })),
            factors,
            relevantCaseIds: q.relevant_case_ids,
            caseOutcomes: q.case_outcomes,
          },
        }),
      );
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Metric functions (pure, exported for tests)
// ---------------------------------------------------------------------------

/** Share of `relevant` ids found among the first k retrieved ids. Null when nothing is relevant. */
export function recallAtK(retrieved: string[], relevant: string[], k: number): number | null {
  const rel = new Set(relevant);
  if (rel.size === 0) return null;
  const top = new Set(retrieved.slice(0, k));
  let hit = 0;
  for (const id of rel) if (top.has(id)) hit++;
  return hit / rel.size;
}

/** Share of golden-labelled cases with an equal predicted outcome (a missing prediction is wrong). */
export function outcomeAccuracy(predicted: Record<string, string>, gold: Record<string, string>): number | null {
  const ids = Object.keys(gold);
  if (ids.length === 0) return null;
  return ids.filter((id) => predicted[id] === gold[id]).length / ids.length;
}

/** Mean absolute difference of shares over the reference outcomes; a missing scenario/outcome counts as 0. */
export function shareDeviation(computed: ReferenceStats, reference: ReferenceStats): number | null {
  let sum = 0;
  let n = 0;
  for (const [scenario, outcomes] of Object.entries(reference)) {
    for (const [label, ref] of Object.entries(outcomes)) {
      sum += Math.abs((computed[scenario]?.[label] ?? 0) - ref);
      n++;
    }
  }
  return n === 0 ? null : sum / n;
}

const STEM_LEN = 5;
function stems(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/ё/g, "е")
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 4)
      .map((w) => w.slice(0, STEM_LEN)),
  );
}

/** Default scenario matcher: at least half of the golden title's word stems occur in the report scenario text. */
export function defaultScenarioMatcher(goldTitle: string, reportText: string): boolean {
  const gold = stems(goldTitle);
  if (gold.size === 0) return false;
  const rep = stems(reportText);
  let hit = 0;
  for (const s of gold) if (rep.has(s)) hit++;
  return hit / gold.size >= 0.5;
}

export type ScenarioMatcher = (goldTitle: string, reportText: string) => boolean;

/** Share of golden scenarios that appear in the report (covered scenarios and `uncovered_scenarios` both count). */
export function scenarioCompleteness(
  report: SynthesisResult["report"],
  gold: { title: string }[],
  match: ScenarioMatcher = defaultScenarioMatcher,
): number | null {
  if (gold.length === 0) return null;
  const texts = [
    ...report.scenarios.map((s) => `${s.title} ${s.description ?? ""}`),
    ...report.uncovered_scenarios.map((s) => s.title),
  ];
  return gold.filter((g) => texts.some((t) => match(g.title, t))).length / gold.length;
}

/** Verbatim check by string comparison, never by a model. */
export function isVerbatim(text: string | undefined, quote: string, offset: number | undefined): boolean {
  if (text === undefined || offset === undefined || quote.length === 0) return false;
  return text.slice(offset, offset + quote.length) === quote;
}

/** Share of case quotes (examples + claim sources) that are verbatim. Null when the report has no quotes. */
export async function quoteAccuracy(
  report: SynthesisResult["report"],
  decisionText: SynthesisResult["decisionText"],
): Promise<number | null> {
  const quotes: { caseId: string; quote: string; offset: number | undefined }[] = [];
  for (const s of report.scenarios) for (const e of s.examples) quotes.push({ caseId: e.case_id, quote: e.quote, offset: e.offset });
  for (const c of report.claims) {
    for (const src of c.sources) {
      if (src.kind === "case" && src.quote !== undefined) quotes.push({ caseId: src.case_id, quote: src.quote, offset: src.offset });
    }
  }
  if (quotes.length === 0) return null;
  let ok = 0;
  for (const q of quotes) if (isVerbatim(await decisionText(q.caseId), q.quote, q.offset)) ok++;
  return ok / quotes.length;
}

/** Claims with no usable source (empty list, or every source lacks its id/path). */
export function unsourcedClaims(report: SynthesisResult["report"]): number {
  const usable = (s: SynthesisResult["report"]["claims"][number]["sources"][number]): boolean =>
    s.kind === "case" ? !!s.case_id : s.kind === "provision" ? !!s.provision_id : !!s.path;
  return report.claims.filter((c) => !c.sources?.some(usable)).length;
}

/** Mirror of LOW_DATA_THRESHOLD in src/core/types.ts (the metrics do not depend on the pipeline code). */
export const DEFAULT_LOW_DATA_THRESHOLD = 5;

/** Checks the limitations section; returns issues, empty when correct. */
export function limitationsIssues(report: SynthesisResult["report"], lowDataThreshold = DEFAULT_LOW_DATA_THRESHOLD): string[] {
  const lim = report.limitations;
  if (!lim) return ["limitations section is missing"];
  const issues: string[] = [];
  if (lim.checked < lim.relevant) issues.push(`checked (${lim.checked}) < relevant (${lim.relevant})`);
  if (report.scenarios.some((s) => s.n > lim.relevant)) issues.push("a scenario has more case groups than limitations.relevant");
  const expectedLow = report.scenarios.filter((s) => s.n < lowDataThreshold).map((s) => s.title).sort();
  const actualLow = [...(lim.low_data ?? [])].sort();
  if (JSON.stringify(expectedLow) !== JSON.stringify(actualLow)) {
    issues.push(`low_data lists [${actualLow.join("; ")}], expected [${expectedLow.join("; ")}]`);
  }
  if (report.scenarios.length === 0 && !(lim.notes ?? []).some((n) => /по базе установить нельзя/i.test(n))) {
    issues.push('no scenarios but notes lack "по базе установить нельзя"');
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface RunEvalOptions {
  jurisdiction?: string;
  domain?: string;
  limit?: number;
  /** Golden dir; default eval/golden. */
  dir?: string;
  /** Pipeline stages; absent stage = its metrics are not measured. Default: real core adapters (eval/stages.ts) if DATABASE_URL is set, else none. */
  stages?: EvalStages;
  /** k for recall@k; default 10. */
  k?: number;
  scenarioMatcher?: ScenarioMatcher;
  lowDataThreshold?: number;
}

const NOT_MEASURED = "не измерено";
const NO_GOLDEN = `${NOT_MEASURED}, нет эталона`;
const noGolden = (field: string): string => `${NO_GOLDEN}: ${field}`;

type StageOutcome = { kind: "ran" } | { kind: "skipped"; reason: string } | { kind: "failed"; reason: string };

const MAX_ERROR = 200;
const short = (text: string): string => (text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR)}…` : text);

/** Short error text plus its cause: database errors put the whole SQL in the message and the reason in `cause`. */
function errorText(e: Error): string {
  const cause = e?.cause instanceof Error ? ` (причина: ${short(e.cause.message || e.cause.name)})` : "";
  return `${e?.name ?? "Error"}: ${short(e?.message ?? String(e))}${cause}`;
}

async function guarded<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; outcome: StageOutcome }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    const e = err as Error;
    if (e?.name === "NotImplementedError") return { ok: false, outcome: { kind: "skipped", reason: `стадия не реализована: ${e.message}` } };
    return { ok: false, outcome: { kind: "failed", reason: errorText(e) } };
  }
}

interface ItemRun {
  result: EvalItemResult;
  outcomes: Record<StageName, StageOutcome>;
}

async function runItem(item: GoldenItem, opts: RunEvalOptions, k: number, notWired: string): Promise<ItemRun> {
  const stages = opts.stages ?? {};
  const metrics: Partial<EvalMetrics> = {};
  const skipped: Partial<Record<MetricName, string>> = {};
  const notes: string[] = [];
  const outcomes = {} as Record<StageName, StageOutcome>;

  const skip = (stage: StageName, reason: string, metricNames: MetricName[], kind: "skipped" | "failed" = "skipped") => {
    outcomes[stage] = { kind, reason };
    for (const m of metricNames) {
      metrics[m] = null;
      skipped[m] = reason;
    }
    if (kind === "failed") notes.push(reason);
  };
  const ran = (stage: StageName) => {
    outcomes[stage] = { kind: "ran" };
  };
  const fail = (stage: StageName, outcome: StageOutcome, names: MetricName[]) => {
    const { kind, reason } = outcome as Exclude<StageOutcome, { kind: "ran" }>;
    skip(stage, kind === "failed" ? `стадия ${stage} упала: ${reason}` : reason, names, kind);
  };

  // Missing golden data is checked first: it holds whether or not the stage is connected.

  // retrieval -> recall@k
  const relevant = item.expected.relevantCaseIds ?? [];
  if (relevant.length === 0) skip("retrieval", noGolden("relevant_case_ids"), ["recallAtK"]);
  else if (!stages.retrieval) skip("retrieval", notWired, ["recallAtK"]);
  else {
    const r = await guarded(() => stages.retrieval!.retrieve(item, k));
    if (!r.ok) fail("retrieval", r.outcome, ["recallAtK"]);
    else {
      metrics.recallAtK = recallAtK(r.value, relevant, k);
      ran("retrieval");
    }
  }

  // extraction -> outcome accuracy
  const goldOutcomes = item.expected.caseOutcomes ?? {};
  if (Object.keys(goldOutcomes).length === 0) skip("extraction", noGolden("case_outcomes"), ["outcomeAccuracy"]);
  else if (!stages.extraction) skip("extraction", notWired, ["outcomeAccuracy"]);
  else {
    const r = await guarded(() => stages.extraction!.labelOutcomes(item, Object.keys(goldOutcomes)));
    if (!r.ok) fail("extraction", r.outcome, ["outcomeAccuracy"]);
    else {
      metrics.outcomeAccuracy = outcomeAccuracy(r.value, goldOutcomes);
      ran("extraction");
    }
  }

  // analytics -> share deviation
  const reference = item.referenceStats ?? {};
  if (Object.values(reference).every((o) => Object.keys(o).length === 0)) {
    skip("analytics", noGolden("reference_stats"), ["shareDeviation"]);
  } else if (!stages.analytics) skip("analytics", notWired, ["shareDeviation"]);
  else {
    const r = await guarded(() => stages.analytics!.shares(item));
    if (!r.ok) fail("analytics", r.outcome, ["shareDeviation"]);
    else {
      metrics.shareDeviation = shareDeviation(r.value, reference);
      ran("analytics");
    }
  }

  // synthesis -> quotes, completeness, unsourced claims, limitations
  const synthMetrics: MetricName[] = ["quoteAccuracy", "scenarioCompleteness", "unsourcedClaims", "limitationsCorrect"];
  if (!stages.synthesis) skip("synthesis", notWired, synthMetrics);
  else {
    const r = await guarded(async () => {
      const out = await stages.synthesis!.synthesize(item);
      return { out, quote: await quoteAccuracy(out.report, out.decisionText) };
    });
    if (!r.ok) fail("synthesis", r.outcome, synthMetrics);
    else {
      const { out, quote } = r.value;
      metrics.quoteAccuracy = quote;
      if (quote === null) skipped.quoteAccuracy = `${NOT_MEASURED}: нечего измерять, в справке нет цитат`;
      metrics.scenarioCompleteness = scenarioCompleteness(out.report, item.expected.scenarios, opts.scenarioMatcher);
      if (metrics.scenarioCompleteness === null) skipped.scenarioCompleteness = noGolden("expected_scenarios");
      metrics.unsourcedClaims = unsourcedClaims(out.report);
      const issues = limitationsIssues(out.report, opts.lowDataThreshold);
      metrics.limitationsCorrect = issues.length === 0 ? 1 : 0;
      notes.push(...issues.map((i) => `limitations: ${i}`));
      ran("synthesis");
    }
  }

  if (item.expected.scenarios.length === 0) skipped.scenarioCompleteness = noGolden("expected_scenarios");

  const result: EvalItemResult = { id: item.id, status: item.status, metrics };
  if (Object.keys(skipped).length > 0) result.skipped = skipped;
  if (notes.length > 0) result.notes = notes;
  return { result, outcomes };
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Why none of the results has a value for the metric: distinct reasons, missing golden data first. */
function nullReason(results: EvalItemResult[], name: MetricName): string {
  const all = [...new Set(results.flatMap((r) => r.skipped?.[name] ?? []))];
  all.sort((a, b) => Number(b.startsWith(NO_GOLDEN)) - Number(a.startsWith(NO_GOLDEN)));
  if (all.length === 0) return `${NOT_MEASURED}: нет данных`;
  const rest = all.length > 3 ? `; и ещё причин: ${all.length - 3}` : "";
  return all.slice(0, 3).join("; ") + rest;
}

function aggregate(results: EvalItemResult[]): StatusAggregate {
  const out = { items: results.length, measured: {} } as StatusAggregate;
  const skipped: Partial<Record<MetricName, string>> = {};
  for (const name of METRIC_NAMES) {
    const vals = results.map((r) => r.metrics[name]).filter(isNumber);
    out.measured[name] = vals.length;
    if (vals.length === 0) {
      out[name] = null;
      skipped[name] = nullReason(results, name);
    } else {
      const total = vals.reduce((a, b) => a + b, 0);
      // unsourced claims are summed (goal 0); every other metric is a mean over items with data
      out[name] = name === "unsourcedClaims" ? total : total / vals.length;
    }
  }
  if (Object.keys(skipped).length > 0) out.skipped = skipped;
  return out;
}

const STAGE_NAMES: StageName[] = ["retrieval", "extraction", "analytics", "synthesis"];

function stageStatuses(runs: ItemRun[]): StageStatus[] {
  return STAGE_NAMES.map((stage) => {
    const outs = runs.map((r) => r.outcomes[stage]);
    const ranN = outs.filter((o) => o.kind === "ran").length;
    const failed = outs.filter((o) => o.kind === "failed");
    const bad = failed[0] ?? outs.find((o) => o.kind === "skipped");
    if (outs.length === 0) return { stage, status: "skipped", reason: "нет вопросов" };
    if (ranN === outs.length) return { stage, status: "ran" };
    // failed on every question it was actually run for
    if (ranN === 0 && failed.length > 0) return { stage, status: "failed", reason: `${failed.length}/${outs.length} вопросов: ${bad?.reason}` };
    if (ranN === 0) return { stage, status: "skipped", reason: bad?.reason };
    return { stage, status: "partial", reason: `${ranN}/${outs.length} вопросов: ${bad?.reason}` };
  });
}

export async function runEval(opts: RunEvalOptions = {}): Promise<EvalReport> {
  const startedAt = new Date().toISOString();
  const k = opts.k ?? 10;
  let items = await loadGolden(opts.dir);
  if (opts.jurisdiction) items = items.filter((i) => i.jurisdiction === opts.jurisdiction);
  if (opts.domain) items = items.filter((i) => i.domain === opts.domain);
  if (opts.limit !== undefined) items = items.slice(0, opts.limit);

  // Real core adapters by default when a database is configured; otherwise no stage is connected.
  const stages = opts.stages ?? (process.env.DATABASE_URL ? (await import("./stages")).createDbStages() : {});
  const notWired = `${NOT_MEASURED}: стадия не подключена${!opts.stages && !process.env.DATABASE_URL ? " (нет DATABASE_URL)" : ""}`;
  const runs: ItemRun[] = [];
  for (const item of items) runs.push(await runItem(item, { ...opts, stages }, k, notWired));

  const byStatus: EvalReport["byStatus"] = {};
  const goldenByStatus: Partial<Record<GoldenStatus, number>> = {};
  for (const status of ["draft", "lawyer_reviewed"] as const) {
    const group = runs.filter((r) => r.result.status === status).map((r) => r.result);
    if (group.length > 0) {
      byStatus[status] = aggregate(group);
      goldenByStatus[status] = group.length;
    }
  }
  return {
    startedAt,
    k,
    byStatus,
    items: runs.map((r) => r.result),
    stages: stageStatuses(runs),
    golden: { questions: items.length, byStatus: goldenByStatus, needCheck: items.reduce((a, i) => a + (i.needCheck ?? 0), 0) },
  };
}

// ---------------------------------------------------------------------------
// Report output
// ---------------------------------------------------------------------------

const METRIC_LABEL: Record<MetricName, string> = {
  recallAtK: "recall@k (дел)",
  outcomeAccuracy: "точность исхода (цель ≥ 0.95)",
  quoteAccuracy: "точность цитат (цель 1.00)",
  shareDeviation: "отклонение долей (меньше — лучше)",
  scenarioCompleteness: "полнота сценариев (цель ≥ 0.90)",
  unsourcedClaims: "утверждения без источника (сумма, цель 0)",
  limitationsCorrect: "раздел «Ограничения» корректен",
};

function fmt(agg: StatusAggregate, name: MetricName): string {
  const v = agg[name];
  if (v === null) return NOT_MEASURED;
  const value = name === "unsourcedClaims" ? String(v) : v.toFixed(3);
  const n = agg.measured[name] ?? 0;
  return n < agg.items ? `${value} (${n} из ${agg.items})` : value;
}

/** Keeps multi-line error messages and pipes from breaking the markdown layout. */
const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|");

export function renderMarkdown(report: EvalReport): string {
  const L: string[] = [];
  L.push(`# Eval report ${report.startedAt}`, "");
  if (report.golden) {
    const st = Object.entries(report.golden.byStatus)
      .map(([s, n]) => `${s}: ${n}`)
      .join(", ");
    L.push(`Вопросов: ${report.golden.questions} (${st || "—"}); пунктов need_check в эталоне: ${report.golden.needCheck}. k = ${report.k ?? "—"}.`, "");
  }
  L.push("> Метрики по `draft` посчитаны на непроверенном эталоне и не являются истиной; `lawyer_reviewed` — отдельно.", "");
  const missing = METRIC_NAMES.filter((name) => !report.items.some((i) => isNumber(i.metrics[name])));
  L.push("## Что не измерено", "");
  if (missing.length === 0) L.push("Все метрики измерены хотя бы на части вопросов.");
  for (const name of missing) L.push(`- ${METRIC_LABEL[name]} — ${oneLine(nullReason(report.items, name))}`);
  L.push("");
  L.push("## Стадии", "", "| Стадия | Статус | Причина |", "|---|---|---|");
  for (const s of report.stages ?? []) L.push(`| ${s.stage} | ${s.status} | ${oneLine(s.reason ?? "")} |`);
  L.push("");
  for (const status of ["draft", "lawyer_reviewed"] as const) {
    const agg = report.byStatus[status];
    L.push(`## Метрики: ${status}`, "");
    if (!agg) {
      L.push("Нет вопросов с этим статусом.", "");
      continue;
    }
    L.push(`Вопросов: ${agg.items}`, "", "| Метрика | Значение | Причина |", "|---|---|---|");
    for (const name of METRIC_NAMES) {
      L.push(`| ${METRIC_LABEL[name]} | ${fmt(agg, name)} | ${oneLine(agg.skipped?.[name] ?? "")} |`);
    }
    L.push("");
  }
  const noted = report.items.filter((i) => i.notes?.length);
  if (noted.length > 0) {
    L.push("## Замечания по вопросам", "");
    for (const i of noted) L.push(`- ${i.id}: ${oneLine(i.notes!.join("; "))}`);
    L.push("");
  }
  return L.join("\n");
}

/** Writes <dir>/<timestamp>.json and .md; returns both paths. */
export async function writeReport(report: EvalReport, dir = "eval/reports"): Promise<{ json: string; md: string }> {
  await mkdir(dir, { recursive: true });
  const base = path.join(dir, report.startedAt.replace(/[:.]/g, "-"));
  await writeFile(`${base}.json`, JSON.stringify(report, null, 2) + "\n");
  await writeFile(`${base}.md`, renderMarkdown(report));
  return { json: `${base}.json`, md: `${base}.md` };
}

/** 1 when some stage failed on every question it was run for. */
export function exitCode(report: EvalReport): 0 | 1 {
  return report.stages?.some((s) => s.status === "failed") ? 1 : 0;
}

function cliOptions(argv: string[]): RunEvalOptions {
  const opts: RunEvalOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const [flag, next] = [argv[i], argv[i + 1]];
    if (flag === "--j" && next) opts.jurisdiction = argv[++i];
    else if (flag === "--d" && next) opts.domain = argv[++i];
    else if (flag === "--limit" && next) opts.limit = Number(argv[++i]);
    else if (flag === "--k" && next) opts.k = Number(argv[++i]);
    else if (flag === "--dir" && next) opts.dir = argv[++i];
  }
  return opts;
}

if (process.argv[1]?.endsWith("run.ts")) {
  loadEnv();
  runEval(cliOptions(process.argv.slice(2)))
    .then(async (r) => {
      const files = await writeReport(r);
      console.log(renderMarkdown(r));
      console.log(`Report: ${files.json}, ${files.md}`);
      process.exitCode = exitCode(r);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
