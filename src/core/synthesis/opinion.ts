import { eq, inArray } from "drizzle-orm";
import { dbOf, type AnalyticsDeps } from "@/core/analytics";
import { loadProvisionContext, type ProvisionContext } from "@/core/analytics/scenarios";
import { schema } from "@/core/db";
import type { LlmClient } from "@/core/llm";
import { OPINION_DISCLAIMER, type Opinion, type ParsedQuery, type Report, type SourceRef } from "@/core/types";

export const OPINION_LIMITATIONS_NOTE = `Раздел «Правовое заключение (мнение модели)» — ${OPINION_DISCLAIMER}; он не заменяет консультацию юриста.`;

export interface OpinionDeps extends AnalyticsDeps {
  parsedQuery?: ParsedQuery;
  feedback?: string[];
}

const OPINION_SYSTEM =
  "Ты пишешь осторожное правовое заключение по вопросу юриста. Это не анализ судебной статистики. " +
  "Используй только вопрос, перечисленные непокрытые сценарии и тексты применимых норм; если норм нет, прямо назови это ограничение. " +
  "Не ссылайся на судебные дела и не придумывай их номера, идентификаторы или цитаты. Не приводишь проценты, доли, n и выводы о практике из базы. " +
  "Разграничивай текст нормы, возможное толкование и факты, которые нужно проверить. Не добавляй заголовок, название модели и дисклеймер: их добавит система. " +
  "Пиши связными абзацами обычного текста. Запрещены markdown-заголовки (#, ##), нумерованные разделы и структура документа — только абзацы и, при необходимости, простые списки.";

async function referencedProvisions(report: Report, deps: AnalyticsDeps): Promise<ProvisionContext[]> {
  const ids = [...new Set(report.uncovered_scenarios.flatMap((u) => u.sources.flatMap((s) => s.kind === "provision" ? [s.provision_id] : [])))];
  if (!ids.length) return [];
  const rows = await dbOf(deps)
    .select({
      id: schema.provisions.id,
      label: schema.provisions.label,
      text: schema.provisions.text,
      actTitle: schema.acts.title,
      actShortTitle: schema.acts.shortTitle,
    })
    .from(schema.provisions)
    .innerJoin(schema.acts, eq(schema.acts.id, schema.provisions.actId))
    .where(inArray(schema.provisions.id, ids));
  return rows.map((row) => ({
    id: row.id,
    label: `${row.label} (${row.actShortTitle ?? row.actTitle})`,
    text: row.text.slice(0, 900),
  }));
}

async function opinionContext(report: Report, deps: OpinionDeps): Promise<{ contexts: ProvisionContext[]; provisions: SourceRef[] }> {
  const contexts = deps.parsedQuery ? await loadProvisionContext(deps.parsedQuery, deps) : [];
  const referenced = await referencedProvisions(report, deps);
  for (const p of referenced) if (!contexts.some((x) => x.id === p.id)) contexts.push(p);
  const provisions: SourceRef[] = contexts.map((p) => ({ kind: "provision", provision_id: p.id }));
  for (const u of report.uncovered_scenarios) {
    for (const s of u.sources) {
      if (s.kind === "provision" && !provisions.some((p) => p.kind === "provision" && p.provision_id === s.provision_id)) provisions.push(s);
    }
  }
  return { contexts, provisions };
}

export function buildOpinionPrompt(report: Report, contexts: ProvisionContext[], feedback: string[] = []): string {
  const lines = [
    `Вопрос юриста: ${report.query}`,
    "",
    "Сценарии, по которым в базе нет дел:",
    ...(report.uncovered_scenarios.length
      ? report.uncovered_scenarios.map((u) => `- ${u.title}${u.basis ? ` — ${u.basis}` : ""}`)
      : ["- Отдельные непокрытые сценарии не выявлены; дай заключение по вопросу только в рамках приведённых норм."]),
    "",
    "Применимые нормы в действующей редакции:",
    ...(contexts.length ? contexts.map((p) => `- ${p.label}: ${p.text}`) : ["- Нормы в базе не разрешены; не выдумывай реквизиты и текст закона."]),
  ];
  if (feedback.length) lines.push("", "Замечания к предыдущему варианту — исправь их:", ...feedback.map((f) => `- ${f}`));
  return lines.join("\n");
}

export async function generateOpinion(report: Report, llm: LlmClient, deps: OpinionDeps): Promise<{ opinion: Opinion; costUsd: number | null; truncated: boolean }> {
  const { contexts, provisions } = await opinionContext(report, deps);
  const res = await llm.generateText({
    role: "synth",
    purpose: "synthesis.opinion",
    jurisdiction: report.jurisdiction,
    domain: report.domain,
    system: OPINION_SYSTEM,
    prompt: buildOpinionPrompt(report, contexts, deps.feedback),
    temperature: 0.2,
  });
  return {
    opinion: { text: res.text.trim(), model: res.model, provisions, disclaimer: OPINION_DISCLAIMER },
    costUsd: res.costUsd,
    truncated: res.truncated,
  };
}

export function withOpinion(report: Report, opinion: Opinion): Report {
  return {
    ...report,
    opinion,
    limitations: {
      ...report.limitations,
      notes: [...report.limitations.notes.filter((n) => n !== OPINION_LIMITATIONS_NOTE), OPINION_LIMITATIONS_NOTE],
    },
  };
}
