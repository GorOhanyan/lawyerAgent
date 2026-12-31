/** One cheap model call: the legal area of the question (when not chosen by the user) and a search reformulation. */
import { z } from "zod";
import type { LlmClient } from "@/core/llm";
import { MAX_QUERY_CHARS } from "@/core/retrieval";
import type { ChatTurn } from "./types";

export interface PlanInput {
  llm: LlmClient;
  question: string;
  history: ChatTurn[];
  jurisdiction: string;
  /** Domain chosen by the user; undefined = detect. */
  domain?: string;
  domains: { slug: string; name: string }[];
  acts: string[];
  signal?: AbortSignal;
}

export interface Plan {
  domain: string | null;
  query: string;
  refs: { act: string; article: string }[];
  costUsd: number | null;
}

const SYSTEM = `Ты помощник юриста-исследователя судебной практики. По вопросу (и предыдущим репликам диалога) подготовь параметры поиска по базе решений судов и законов. Отвечай только JSON.`;

export async function planSearch(i: PlanInput): Promise<Plan> {
  const slugs = i.domains.map((d) => d.slug);
  const schema = z.object({
    ...(i.domain ? {} : { domain: z.enum(slugs as [string, ...string[]]) }),
    search_query: z.string().min(2).max(MAX_QUERY_CHARS),
    norms: z.array(z.object({ act: z.string(), article: z.string() })).max(4),
  });
  const recent = i.history
    .slice(-4)
    .map((t) => `${t.role === "user" ? "Юрист" : "Ассистент"}: ${t.content.slice(0, 600)}`)
    .join("\n");
  const prompt = [
    i.domain ? "" : `Направления (выбери одно, самое подходящее по сути последнего вопроса):\n${i.domains.map((d) => `- ${d.slug}: ${d.name}`).join("\n")}`,
    `search_query: 6–14 ключевых слов и юридических терминов через пробел для полнотекстового поиска по тексту судебных решений (термины, как их пишут суды; без вопросительных слов и союзов). Если последний вопрос — уточнение, учти контекст предыдущих реплик.`,
    `norms: до 4 статей законов, которые почти наверняка применяются (act — ТОЧНО одно название из списка, article — номер статьи, например "22" или "39.20"); если не уверен, оставь пустой массив.\nСписок актов: ${i.acts.join("; ")}`,
    recent ? `Предыдущие реплики:\n${recent}` : "",
    `Последний вопрос юриста: ${i.question}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await i.llm.generateObject({
    role: "decision",
    purpose: "chat.plan",
    jurisdiction: i.jurisdiction,
    domain: i.domain,
    system: SYSTEM,
    prompt,
    schema,
    schemaName: "chat_plan",
    temperature: 0,
    maxTokens: 1500,
    reasoning: "off",
    timeoutMs: 20_000,
    retry: { attempts: 2 },
    signal: i.signal,
  });
  const data = r.data as { domain?: string; search_query: string; norms: { act: string; article: string }[] };
  return {
    domain: i.domain ?? data.domain ?? null,
    query: data.search_query,
    refs: data.norms.filter((n) => i.acts.includes(n.act)),
    costUsd: r.costUsd,
  };
}
