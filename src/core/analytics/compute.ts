/** Scenario statistics, coverage against the theoretical map, limitations and deterministic claims. All numbers come from code. */
import { LOW_DATA_THRESHOLD } from "@/core/types";
import type { CaseExample, Claim, InstanceLevel, Limitations, ParsedQuery, Report, Scenario, UncoveredScenario } from "@/core/types";
import { getRegistry } from "@/plugins/registry";
import { loadCards, loadCardsForDecisions } from "./cards";
import { pct, pctRange } from "./format";
import { assignScenarios, buildScenarioMap, discoverScenarios, mergeScenarios } from "./scenarios";
import { factorStats, groupVotes, outcomeShares, type GroupVote } from "./stats";
import type { AnalyticsDeps, CardForStats, ExclusionStats, LoadedCard, ScenarioDraft } from "./types";

export const UNASSIGNED_TITLE = "Вне карты сценариев (не отнесено ни к одному сценарию)";
const EXAMPLES_PER_SCENARIO = 3;
const INSTANCES: readonly string[] = ["first", "appeal", "cassation", "supervisory", "supreme", "other"];

function domainVocab(q: ParsedQuery, deps: AnalyticsDeps) {
  try {
    const d = (deps.registry ?? getRegistry()).domain(q.filters.domain);
    const labels: Record<string, string> = {};
    for (const f of d.taxonomy.factors) labels[f.code] = f.label;
    const outcomeLabels: Record<string, string> = {};
    for (const o of d.outcomes.outcomes) outcomeLabels[o.code] = o.label;
    return { outcomeCodes: d.outcomes.outcomes.map((o) => o.code), factorLabels: labels, outcomeLabels };
  } catch {
    return { outcomeCodes: [] as string[], factorLabels: {} as Record<string, string>, outcomeLabels: {} as Record<string, string> };
  }
}

const isVerbatim = (c: LoadedCard, q: { quote: string; start: number }) =>
  q.quote.length > 0 && c.text.slice(q.start, q.start + q.quote.length) === q.quote;

const validUrl = (u: string | null) => {
  if (!u) return undefined;
  try {
    return new URL(u).href === "" ? undefined : u;
  } catch {
    return undefined;
  }
};

/** Up to N examples from distinct case groups, one per outcome first. Only quotes that pass the string check. */
function pickExamples(votes: GroupVote[], cards: Map<string, LoadedCard>, outcomeOrder: string[], counters: { bad: number }): CaseExample[] {
  const candidates = votes.flatMap((v) => {
    const groupCards = v.cardIds.map((id) => cards.get(id)!).sort((a, b) => b.decisionDate.localeCompare(a.decisionDate));
    for (const c of groupCards) {
      const good = c.quotes.filter((q) => isVerbatim(c, q));
      counters.bad += c.quotes.length - good.length;
      if (good[0]) return [{ vote: v, card: c, quote: good[0] }];
    }
    return [];
  });
  const rank = (o: string) => (outcomeOrder.includes(o) ? outcomeOrder.indexOf(o) : outcomeOrder.length);
  candidates.sort((a, b) => rank(a.vote.outcome) - rank(b.vote.outcome) || a.card.decisionDate.localeCompare(b.card.decisionDate));
  const picked: typeof candidates = [];
  const usedOutcomes = new Set<string>();
  for (const c of candidates) {
    if (picked.length < EXAMPLES_PER_SCENARIO && !usedOutcomes.has(c.vote.outcome)) {
      picked.push(c);
      usedOutcomes.add(c.vote.outcome);
    }
  }
  for (const c of candidates) {
    if (picked.length < EXAMPLES_PER_SCENARIO && !picked.includes(c)) picked.push(c);
  }
  return picked.map(({ vote, card, quote }) => ({
    case_id: card.decisionId,
    quote: quote.quote,
    offset: quote.start,
    court: card.court,
    case_number: card.caseNumber,
    decision_date: card.decisionDate,
    ...(validUrl(card.url) ? { url: card.url! } : {}),
    outcome: vote.outcome,
  }));
}

export interface ScenarioStatsResult {
  scenarios: Scenario[];
  uncovered: UncoveredScenario[];
  exclusions: ExclusionStats;
  /** Case groups that voted. */
  groups: number;
  /** Voting groups that fit no scenario (shown in the explicit unassigned row). */
  unassigned: number;
  /** Cards that were used (voters), for coverage of period / regions / instances. */
  voters: LoadedCard[];
}

/**
 * Builds scenarios with stats and lists theoretical scenarios without cases.
 * One case group = one vote and belongs to ONE scenario (plurality of its cards' assignments).
 */
export async function computeScenarioStats(args: {
  q: ParsedQuery;
  scenarios: ScenarioDraft[];
  assignment: Map<string, string[]>;
  /** Preloaded cards; default: loaded by the ids in `assignment`. */
  cards?: LoadedCard[];
  deps?: AnalyticsDeps;
}): Promise<ScenarioStatsResult> {
  const { q, scenarios: drafts, assignment, deps = {} } = args;
  const cards = args.cards ?? (await loadCards([...assignment.keys()], deps));
  const byId = new Map(cards.map((c) => [c.cardId, c]));
  const { outcomeCodes, factorLabels } = domainVocab(q, deps);

  const { votes, excluded } = groupVotes(cards);
  const counters = { bad: 0 };

  // group -> scenario title by plurality over the group's cards; ties go to the earlier scenario in the map
  const order = new Map(drafts.map((d, i) => [d.title, i]));
  const scenarioOf = (v: GroupVote): string => {
    const counts = new Map<string, number>();
    for (const id of v.cardIds) {
      const t = assignment.get(id)?.find((x) => order.has(x));
      if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || order.get(a[0])! - order.get(b[0])!)[0]?.[0] ?? UNASSIGNED_TITLE;
  };
  const buckets = new Map<string, GroupVote[]>();
  for (const v of votes) buckets.set(scenarioOf(v), [...(buckets.get(scenarioOf(v)) ?? []), v]);

  const toStatsCards = (vs: GroupVote[]): CardForStats[] =>
    vs.flatMap((v) => v.cardIds.map((id) => byId.get(id)!)).map((c) => ({ ...c, labelStatus: undefined }));

  const build = (title: string, description: string | undefined, vs: GroupVote[]): Scenario => {
    const sc = toStatsCards(vs);
    const n = vs.length;
    return {
      title,
      ...(description ? { description } : {}),
      n,
      outcomes: outcomeShares(sc, outcomeCodes),
      factors: factorStats(sc, outcomeCodes, factorLabels),
      examples: pickExamples(vs, byId, outcomeCodes, counters),
      ...(n === 1 ? { rare: true } : {}),
      ...(n < LOW_DATA_THRESHOLD ? { low_data: true } : {}),
    };
  };

  const scenarios: Scenario[] = [];
  const uncovered: UncoveredScenario[] = [];
  for (const d of drafts) {
    const vs = buckets.get(d.title);
    if (vs?.length) {
      scenarios.push(build(d.title, d.description, vs));
      continue;
    }
    const attached = cards.filter((c) => assignment.get(c.cardId)?.includes(d.title)).length;
    const basis = [d.basis ?? d.description, attached ? `Дел отнесено: ${attached}, но все исключены из долей (спорная разметка исхода).` : ""]
      .filter(Boolean)
      .join(" ");
    uncovered.push({
      title: d.title,
      ...(basis ? { basis } : {}),
      sources: (d.provisionIds ?? []).map((provision_id) => ({ kind: "provision" as const, provision_id })),
    });
  }
  scenarios.sort((a, b) => b.n - a.n); // stable: equal n keep the order of the map
  const un = buckets.get(UNASSIGNED_TITLE);
  if (un?.length) {
    scenarios.push(build(UNASSIGNED_TITLE, "Дела, которые модель не смогла отнести ни к одному сценарию карты. Показаны отдельно, не как «прочие».", un));
  }

  return {
    scenarios,
    uncovered,
    exclusions: { ...excluded, badQuotes: counters.bad },
    groups: votes.length,
    unassigned: un?.length ?? 0,
    voters: votes.flatMap((v) => v.cardIds.map((id) => byId.get(id)!)),
  };
}

// ---------------------------------------------------------------------------
// Limitations
// ---------------------------------------------------------------------------

export function buildLimitations(args: {
  q: ParsedQuery;
  checked: number;
  result: ScenarioStatsResult;
  missingCards: number;
  missingSources?: string[];
  /** Relevance judgements that failed (candidate kept unchecked) and the number judged. */
  judgeFallbacks?: number;
  judged?: number;
}): Limitations {
  const { q, checked, result, missingCards } = args;
  const x = result.exclusions;
  const dates = result.voters.map((c) => c.decisionDate).sort();
  const regions = [...new Set(result.voters.map((c) => c.region).filter((r): r is string => !!r))].sort();
  const instances = [...new Set(result.voters.map((c) => c.instance).filter((i) => INSTANCES.includes(i)))] as InstanceLevel[];
  const notes: string[] = [];
  if (result.groups === 0) notes.push("По базе установить нельзя: нет размеченных дел, подходящих под запрос.");
  if (x.disputed) notes.push(`Исключено из долей ${x.disputed} карточек со спорной разметкой исхода (ИИ-совет не пришёл к согласию, ждут проверки юриста).`);
  if (x.pending) notes.push(`Не учтено ${x.pending} карточек: разметка исхода ещё не выполнена.`);
  if (x.rejected) notes.push(`Не учтено ${x.rejected} карточек, отклонённых при проверке (не решение по существу).`);
  if (x.noOutcome) notes.push(`Не учтено ${x.noOutcome} карточек без итогового исхода дела: дело возвращено на новое рассмотрение либо исход старшей инстанции не размечен или спорный.`);
  if (x.mergedInstances) notes.push(`${x.mergedInstances} карточек — решения других инстанций тех же дел: каждое дело учтено один раз по итоговому исходу.`);
  if (missingCards) notes.push(`По ${missingCards} найденным решениям карточка не построена, они в статистику не вошли.`);
  if (x.badQuotes) notes.push(`${x.badQuotes} цитат исключены: не прошли дословную сверку с текстом решения.`);
  if (result.unassigned) notes.push(`${result.unassigned} дел не отнесены ни к одному сценарию карты (показаны отдельной строкой).`);
  if (result.uncovered.length) notes.push(`Сценариев без дел в базе: ${result.uncovered.length} (см. «Не охвачено практикой в базе»).`);
  if (args.judgeFallbacks) {
    const of = args.judged ? ` из ${args.judged}` : "";
    notes.push(
      `Проверка релевантности не выполнена для ${args.judgeFallbacks}${of} найденных решений (сбой модели): они оставлены в выборке без проверки${args.judged && args.judgeFallbacks >= args.judged ? " — фильтр релевантности фактически не работал" : ""}.`,
    );
  }
  notes.push("Дела, которых нет в базе, не учитываются: по базе установить нельзя, как их суды решили.");
  return {
    checked,
    relevant: result.groups,
    period: dates.length ? { from: dates[0]!, to: dates[dates.length - 1]! } : (q.filters.period ?? { from: null, to: null }),
    regions: regions.length ? regions : (q.filters.regions ?? []),
    instances: instances.length ? instances : (q.filters.instances ?? []),
    missing_sources: args.missingSources ?? [],
    low_data: result.scenarios.filter((s) => s.low_data).map((s) => s.title),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Claims (deterministic): every statement of the statistics with its source
// ---------------------------------------------------------------------------

export function buildClaims(scenarios: Scenario[], uncovered: UncoveredScenario[], outcomeLabels: Record<string, string> = {}): Claim[] {
  const claims: Claim[] = [];
  scenarios.forEach((s, i) => {
    const path = `scenarios[${i}]`;
    claims.push({
      text: `Сценарий «${s.title}»: ${s.n} дел (одно дело — один голос)${s.rare ? "; редкая позиция" : ""}${s.low_data ? "; мало данных" : ""}.`,
      sources: [{ kind: "stat", path }],
    });
    s.outcomes.forEach((o, j) => {
      claims.push({
        text: `Сценарий «${s.title}»: исход «${outcomeLabels[o.label] ?? o.label}» — ${pct(o.share)} (${o.n} из ${s.n}; 95% ДИ ${pctRange(o.ci_low, o.ci_high)}).`,
        sources: [{ kind: "stat", path: `${path}.outcomes[${j}]` }],
      });
    });
    s.factors.forEach((f, j) => {
      claims.push({
        text: `Сценарий «${s.title}»: суды ссылались на «${f.label}» в ${f.n} из ${s.n} дел (${pct(f.share)}).`,
        sources: [{ kind: "stat", path: `${path}.factors[${j}]` }],
      });
    });
    s.examples.forEach((e) => {
      claims.push({
        text: `Дело ${e.case_number ?? e.case_id}${e.decision_date ? ` от ${e.decision_date}` : ""}: «${e.quote}»`,
        sources: [{ kind: "case", case_id: e.case_id, quote: e.quote, offset: e.offset }],
      });
    });
  });
  uncovered.forEach((u, i) => {
    claims.push({
      text: `Сценарий «${u.title}» ожидается по нормам, но дел по нему в базе нет.`,
      sources: u.sources.length ? u.sources : [{ kind: "stat", path: `uncovered_scenarios[${i}]` }],
    });
  });
  return claims;
}

// ---------------------------------------------------------------------------
// End to end
// ---------------------------------------------------------------------------

export interface AnalyzeArgs {
  q: ParsedQuery;
  /** Relevant decisions from retrieval (searchUntilSaturation). */
  decisionIds: string[];
  /** Candidates checked by the relevance filter. */
  checked?: number;
  missingSources?: string[];
  /** From SaturationStats: failed relevance judgements / judged candidates. */
  judgeFallbacks?: number;
  judged?: number;
}

/** cards -> scenario map (theory + practice, council.union) -> assignment -> stats -> Report (without synthesized text). */
export async function analyzeQuery(args: AnalyzeArgs, deps: AnalyticsDeps = {}): Promise<{ report: Report; result: ScenarioStatsResult; drafts: ScenarioDraft[] }> {
  const { q } = args;
  const cards = await loadCardsForDecisions(args.decisionIds, q.filters, deps);
  const missingCards = args.decisionIds.length - new Set(cards.map((c) => c.decisionId)).size;
  const voters = cards.filter((c) => !c.labelStatus || c.labelStatus === "agreed" || c.labelStatus === "human_verified").filter((c) => c.finalOutcome);

  const [theory, practice] = await Promise.all([
    buildScenarioMap(q, deps),
    discoverScenarios(q, voters.map((c) => c.summary), deps),
  ]);
  const drafts = mergeScenarios(theory, practice);
  const assignment = await assignScenarios(drafts, voters.map((c) => c.cardId), { ...deps, q });
  const result = await computeScenarioStats({ q, scenarios: drafts, assignment, cards, deps });

  const report: Report = {
    query: q.text,
    jurisdiction: q.filters.jurisdiction,
    domain: q.filters.domain,
    scenarios: result.scenarios,
    uncovered_scenarios: result.uncovered,
    limitations: buildLimitations({ q, checked: args.checked ?? args.decisionIds.length, result, missingCards, missingSources: args.missingSources, judgeFallbacks: args.judgeFallbacks, judged: args.judged }),
    claims: buildClaims(result.scenarios, result.uncovered, domainVocab(q, deps).outcomeLabels),
    generated_at: new Date().toISOString(),
  };
  return { report, result, drafts };
}

/**
 * Shares in the shape of eval's AnalyticsStage: scenario key -> outcome code -> share.
 * Every scenario is keyed by its title and by "s<position>" (so a golden id like "s1" can be looked up too).
 */
export function reportShares(report: Report): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  report.scenarios.forEach((s, i) => {
    const shares = Object.fromEntries(s.outcomes.map((o) => [o.label, o.share]));
    out[s.title] = shares;
    out[`s${i + 1}`] = shares;
  });
  return out;
}
