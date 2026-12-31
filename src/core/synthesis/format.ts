import { pct, pctRange } from "@/core/analytics/format";
import type { Claim, Opinion, Report, Scenario, SourceRef } from "@/core/types";

export const OPINION_HEADING = "## Правовое заключение (мнение модели)";
export const DEFAULT_DETAILED_SCENARIOS = 5;
export const DEFAULT_EXAMPLE_COUNT = 3;

export interface ClaimCitation {
  number: number;
  claimIndex: number;
}

export interface ScenarioEntry {
  scenario: Scenario;
  index: number;
}

export function selectScenarioEntries(report: Report, detailedCount = DEFAULT_DETAILED_SCENARIOS): { detailed: ScenarioEntry[]; compact: ScenarioEntry[] } {
  const entries = report.scenarios.map((scenario, index) => ({ scenario, index })).sort((a, b) => b.scenario.n - a.scenario.n || a.index - b.index);
  return { detailed: entries.slice(0, Math.max(0, detailedCount)), compact: entries.slice(Math.max(0, detailedCount)) };
}

export function describeClaimSource(source: SourceRef): string {
  if (source.kind === "case") return `дело ${source.case_id}${source.offset !== undefined ? `, символ ${source.offset}` : ""}`;
  if (source.kind === "provision") return `норма ${source.provision_id}`;
  return `расчёт: ${source.path}`;
}

/** Converts model-only claim ids to ordinary footnotes and removes service markup. */
export function linkClaims(text: string, claims: readonly Claim[]): { text: string; citations: ClaimCitation[]; invalid: string[] } {
  const citations: ClaimCitation[] = [];
  const invalid: string[] = [];
  let cleaned = text
    .replace(/\[\[[^\]]*\]\]/g, "")
    .replace(/^>\s*⚠[^\n]*(?:Справка не прошла|автоматическ)[^\n]*\n?/i, "");
  cleaned = cleaned.replace(/\[C(\d+)\]/g, (marker, raw: string) => {
    const claimIndex = Number(raw) - 1;
    if (claimIndex < 0 || claimIndex >= claims.length) {
      invalid.push(marker);
      return "";
    }
    let citation = citations.find((c) => c.claimIndex === claimIndex);
    if (!citation) {
      citation = { number: citations.length + 1, claimIndex };
      citations.push(citation);
    }
    return `[${citation.number}]`;
  });
  cleaned = cleaned
    .replace(/\[C#\]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .trim();
  return { text: cleaned, citations, invalid };
}

export function renderClaimSources(citations: readonly ClaimCitation[], claims: readonly Claim[]): string {
  if (citations.length === 0) return "";
  return [
    "## Источники",
    "",
    ...citations.map(({ number, claimIndex }) => {
      const claim = claims[claimIndex]!;
      return `- [${number}] ${claim.text} (${claim.sources.map(describeClaimSource).join("; ")})`;
    }),
  ].join("\n");
}

export function caseExampleHref(example: Report["scenarios"][number]["examples"][number]): string {
  return `/cases/${example.case_id}?o=${example.offset}&l=${example.quote.length}#quote`;
}

export function renderOpinion(opinion: Opinion): string {
  const provisions = opinion.provisions.length
    ? `\n\nНормы: ${opinion.provisions.map((source) => source.kind === "provision" ? source.provision_id : "недопустимый источник").join("; ")}`
    : "";
  return `${OPINION_HEADING}\n\n${opinion.text}\n\nМодель: ${opinion.model}\n\n*${opinion.disclaimer}*${provisions}`;
}

function scenarioOutcomeLines(entry: ScenarioEntry, outcomeLabels: Record<string, string>): string[] {
  const { scenario } = entry;
  const lines = [
    `### ${entry.index + 1}. ${scenario.title} — ${scenario.n} дел${scenario.rare ? " (редкая позиция)" : scenario.low_data ? " (мало данных)" : ""}`,
    "",
  ];
  if (scenario.description) lines.push(scenario.description, "");
  if (scenario.outcomes.length === 0) lines.push("- Исходы по базе установить нельзя.");
  for (const outcome of scenario.outcomes) {
    lines.push(`- ${outcomeLabels[outcome.label] ?? outcome.label}: ${pct(outcome.share)} (${outcome.n} из ${scenario.n}; 95% ДИ ${pctRange(outcome.ci_low, outcome.ci_high)}).`);
  }
  if (scenario.factors.length) {
    lines.push("", "На что ссылались суды:");
    for (const factor of scenario.factors) lines.push(`- ${factor.label}: ${factor.n} из ${scenario.n} дел (${pct(factor.share)}).`);
  }
  return lines;
}

function compactScenarioLine(entry: ScenarioEntry, outcomeLabels: Record<string, string>): string {
  const { scenario } = entry;
  const outcomes = scenario.outcomes.map((o) => `${outcomeLabels[o.label] ?? o.label} — ${pct(o.share)}`).join(", ");
  return `- ${scenario.title}: n=${scenario.n}${scenario.rare ? ", редкая позиция" : scenario.low_data ? ", мало данных" : ""}${outcomes ? `; ${outcomes}` : "; исходы по базе установить нельзя"}.`;
}

export function selectReportExamples(report: Report, detailedCount = DEFAULT_DETAILED_SCENARIOS, exampleCount = DEFAULT_EXAMPLE_COUNT) {
  const { detailed, compact } = selectScenarioEntries(report, detailedCount);
  const examples: Report["scenarios"][number]["examples"] = [];
  const seen = new Set<string>();
  for (const { scenario } of [...detailed, ...compact]) {
    for (const example of scenario.examples) {
      if (seen.has(example.case_id)) continue;
      seen.add(example.case_id);
      examples.push(example);
      if (examples.length >= exampleCount) return examples;
    }
  }
  return examples;
}

function limitationLines(report: Report): string[] {
  const l = report.limitations;
  const period = l.period.from || l.period.to ? `${l.period.from ?? "…"} — ${l.period.to ?? "…"}` : "не определён";
  const coverage = `Период: ${period}. Регионы: ${l.regions.join(", ") || "не определены"}. Инстанции: ${l.instances.join(", ") || "не определены"}. Источники вне базы: ${l.missing_sources.join(", ") || "не указаны"}.`;
  const lowData = l.low_data.length ? `Мало данных (n < 5) по ${l.low_data.length} сценариям; они отмечены выше.` : "Сценариев с n < 5 нет.";
  const exclusions = l.notes.length ? ` Дополнительные оговорки (${l.notes.length}) сохранены в структурированных ограничениях отчёта.` : "";
  return [
    `- Найдено релевантных дел: ${l.relevant} из ${l.checked} проверенных; одно дело учтено один раз по итоговому исходу.`,
    `- ${coverage}`,
    `- ${lowData}${exclusions}`,
  ];
}

/** Deterministic report body: no model-written numbers, duplicated scenarios or internal markers. */
export function renderTail(
  report: Report,
  outcomeLabels: Record<string, string> = {},
  options: { detailedScenarios?: number; exampleCount?: number } = {},
): string {
  const { detailed, compact } = selectScenarioEntries(report, options.detailedScenarios ?? DEFAULT_DETAILED_SCENARIOS);
  const out: string[] = ["## Сценарии и доли исходов", ""];
  if (detailed.length === 0) out.push("Релевантных дел в базе не найдено: по базе установить нельзя.", "");
  detailed.forEach((entry, position) => out.push(...scenarioOutcomeLines({ ...entry, index: position }, outcomeLabels), ""));
  if (compact.length) out.push("### Другие сценарии", "", ...compact.map((entry) => compactScenarioLine(entry, outcomeLabels)), "");

  const examples = selectReportExamples(report, options.detailedScenarios ?? DEFAULT_DETAILED_SCENARIOS, options.exampleCount ?? DEFAULT_EXAMPLE_COUNT);
  if (examples.length) {
    out.push("## Примеры из решений", "");
    for (const example of examples) {
      const meta = [example.court, example.case_number && `дело № ${example.case_number}`, example.decision_date].filter(Boolean).join(", ");
      out.push(`> «${example.quote}»`, "", `[${meta || "Решение из базы"}](${caseExampleHref(example)})${example.url ? ` · [первоисточник](${example.url})` : ""}`, "");
    }
  }

  out.push("## Чего в базе нет", "");
  if (report.uncovered_scenarios.length === 0) out.push("Сценариев без дел не выявлено.", "");
  for (const uncovered of report.uncovered_scenarios) {
    out.push(`- ${uncovered.title}${uncovered.basis ? ` — ${uncovered.basis}` : ""}. По базе установить нельзя.`);
  }
  if (report.opinion) out.push("", renderOpinion(report.opinion), "");
  out.push("", "## Ограничения ответа", "", ...limitationLines(report));
  if (report.limitations.notes.length) {
    out.push("", `<details><summary>Все оговорки (${report.limitations.notes.length})</summary>`, "", ...report.limitations.notes.map((note) => `- ${note}`), "", "</details>");
  }
  return out.join("\n").trim();
}
