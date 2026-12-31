import type { DomainPlugin, TaxonomyTopic } from "@/plugins/registry";
import { MAX_TEXT_CHARS } from "./schema";

/** Head + tail for very long decisions (the operative part is at the end). */
export function clipText(text: string, max = MAX_TEXT_CHARS): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  return `${text.slice(0, head)}\n[… фрагмент пропущен …]\n${text.slice(text.length - (max - head))}`;
}

const leafLines = (ts: TaxonomyTopic[], depth = 0): string[] =>
  ts.flatMap((t) => [
    `${"  ".repeat(depth)}- ${t.code}: ${t.label}`,
    ...leafLines(t.subtopics ?? [], depth + 1),
  ]);

export const EXTRACT_SYSTEM =
  "Ты помощник юриста: извлекаешь структурированную карточку из текста судебного акта. " +
  "Используй только текст акта, ничего не добавляй от себя. Если сведений нет — null или пустой список.";

export function buildExtractPrompt(domain: DomainPlugin, text: string): string {
  return [
    `Направление: ${domain.name} (${domain.slug}).`,
    domain.prompts.extract,
    "",
    "Заполни карточку:",
    "- topics: коды из списка тем ниже (предпочитай самые частные коды).",
    "- summary: фабула и итог в 2–3 предложениях.",
    "- claims: требования истца, по одному на элемент.",
    "- factors: ключевые обстоятельства, на которых суд построил вывод. factor — код из словаря факторов (если ничего не подходит — короткий свой код); " +
      "direction: pro — обстоятельство в пользу истца, contra — против, neutral — нейтрально; " +
      "quote — ДОСЛОВНЫЙ фрагмент акта (до 300 символов, без изменений, пересказа и многоточий), подтверждающий фактор.",
    "- provisions: нормы, применённые судом. raw_ref — как написано в акте; act — акт как в тексте («ЖК РФ», «218-ФЗ»); " +
      "article, part, item — только числа без «ст.», «ч.», «п.»; quote — дословный фрагмент, где норма применена (или null).",
    "- overturned: true только если сам текст говорит, что это решение отменено вышестоящей инстанцией, иначе null.",
    "Исход дела НЕ определяй: он размечается отдельно.",
    "",
    "Темы:",
    ...leafLines(domain.taxonomy.topics),
    "",
    "Словарь факторов:",
    ...domain.taxonomy.factors.map((f) => `- ${f.code}: ${f.label}`),
    "",
    "<decision>",
    clipText(text),
    "</decision>",
  ].join("\n");
}

export const OUTCOME_SYSTEM =
  "Ты юрист-разметчик. Определяешь исход судебного акта по резолютивной части строго из закрытого списка кодов.";

export function buildOutcomePrompt(domain: DomainPlugin, text: string): string {
  return [
    `Направление: ${domain.name} (${domain.slug}).`,
    "Определи исход по основному требованию истца в этом судебном акте.",
    domain.prompts.outcome ?? "Исход определяй по резолютивной части.",
    "Если по тексту исход установить нельзя — outcome: null. confidence — твоя уверенность от 0 до 1.",
    "",
    "Допустимые коды исходов:",
    ...domain.outcomes.outcomes.map((o) => `- ${o.code}: ${o.label}${o.description ? ` — ${o.description}` : ""}`),
    "",
    "<decision>",
    clipText(text),
    "</decision>",
  ].join("\n");
}
