/** Pure helpers (safe for client components): narrative splitting and Markdown export. */
import { OPINION_HEADING, linkClaims, renderClaimSources, renderTail, describeClaimSource } from "@/core/synthesis/format";
import type { Claim, Report, SourceRef } from "@/core/types";

const TAIL_HEADINGS = /^##\s+(?:Сценарии и доли исходов|Не охвачено|Чего в базе нет|Ограничения)/m;

export function splitNarrative(text: string): string {
  const match = TAIL_HEADINGS.exec(text);
  return (match ? text.slice(0, match.index) : text).trimEnd();
}

/** Legacy claim ids, retained for old stored reports and tests. */
export function citedClaims(text: string, claims: readonly Claim[]): number[] {
  const seen: number[] = [];
  for (const match of text.matchAll(/\[C(\d+)\]/g)) {
    const n = Number(match[1]);
    if (n >= 1 && n <= claims.length && !seen.includes(n)) seen.push(n);
  }
  return seen;
}

export function describeSource(source: SourceRef): string {
  return describeClaimSource(source);
}

export function opinionMarkdown(report: Report): string {
  const opinion = report.opinion;
  if (!opinion) return "";
  return [
    OPINION_HEADING,
    "",
    opinion.text,
    "",
    `Модель: ${opinion.model}`,
    "",
    `*${opinion.disclaimer}*`,
    ...(opinion.provisions.length ? ["", `Нормы: ${opinion.provisions.map(describeSource).join("; ")}`] : []),
  ].join("\n");
}

export function structuredMarkdown(report: Report, outcomeLabels: Record<string, string> = {}): string {
  return renderTail(report, outcomeLabels);
}

/** Downloadable справка: clean user Markdown; legacy [C#] ids are converted on export too. */
export function reportToMarkdown(stored: {
  report: Report;
  text: string | null;
  status: string;
  outcome_labels?: Record<string, string>;
  created_at?: string;
}): string {
  const { report } = stored;
  const head = [`# Справка: ${report.query}`, "", `Юрисдикция: ${report.jurisdiction}; направление: ${report.domain}${stored.created_at ? `; ${stored.created_at}` : ""}`, ""];
  if (stored.status === "flagged") head.push("> Справка не прошла автоматическую проверку полностью — проверьте вручную. Замечания доступны в аудите.", "");
  const storedBody = stored.text?.trim() ? stored.text.trim() : structuredMarkdown(report, stored.outcome_labels);
  const withOpinion = report.opinion && !storedBody.includes(OPINION_HEADING) ? `${storedBody}\n\n${opinionMarkdown(report)}` : storedBody;
  const linked = linkClaims(withOpinion, report.claims);
  const sources = linked.citations.length ? `\n\n${renderClaimSources(linked.citations, report.claims)}` : "";
  return [...head, linked.text + sources, ""].join("\n");
}
