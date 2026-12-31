/** Query parsing: filters + scenario features + provision references (LLM, with a regex baseline). */
import { z } from "zod";
import { getLlm } from "@/core/llm";
import type { ParsedQuery, QueryFilters } from "@/core/types";
import { InstanceLevel } from "@/core/types";
import { getRegistry, type TaxonomyTopic } from "@/plugins/registry";
import type { AnalyticsDeps } from "./types";

const FEATURE_RE =
  /(?:(?:не\s+)?(?:более|менее|свыше|выше|ниже|превышающ\p{L}+|не\s+превышающ\p{L}+)\s+|[<>≥≤+]\s*)?\d+(?:[.,]\d+)?\s*(?:%|процент\p{L}*)(?:\s+(?:площади|стоимости|суммы|от\s+\p{L}+))?/giu;
const PROVISION_RE = /(?:(?:п|пп|ч)\.\s*\d+(?:\.\d+)?\s*)*ст\.\s*\d+(?:\.\d+(?:-\d+(?![\d.]*\d))?)?(?:\s*(?:\d+-ФЗ|[А-ЯЁ]{2,}(?:\s*РФ)?))?/gu;

const clean = (s: string) => s.trim().replace(/\s+/g, " ");

function unique(list: string[]): string[] {
  const seen = new Set<string>();
  return list.map(clean).filter((s) => {
    const k = s.toLowerCase();
    if (!s || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Deterministic part: numeric scenario features ("> 10% площади") and norm references. */
export function baselineFeatures(text: string): { features: string[]; provisions: string[] } {
  return {
    features: unique(text.match(FEATURE_RE) ?? []),
    provisions: unique(text.match(PROVISION_RE) ?? []),
  };
}

const flatten = (ts: TaxonomyTopic[]): string[] => ts.flatMap((t) => [t.code, ...flatten(t.subtopics ?? [])]);

const ParseSchema = z.object({
  features: z.array(z.string()),
  topics: z.array(z.string()),
  provisions: z.array(z.string()),
  period: z.object({ from: z.string().date().nullable(), to: z.string().date().nullable() }).nullable(),
  regions: z.array(z.string()),
  instances: z.array(InstanceLevel),
});

/**
 * ParsedQuery = the caller's filters + features (what distinguishes scenarios: thresholds, facts, roles),
 * taxonomy topics and provisions. Explicit filters always win over what the model read from the text.
 * If the model fails, the regex baseline is returned (the pipeline must not die on a parser hiccup).
 */
export async function parseQuery(text: string, filters: QueryFilters, deps: AnalyticsDeps = {}): Promise<ParsedQuery> {
  const base = baselineFeatures(text);
  let allowedTopics: string[] = [];
  let topicList = "";
  try {
    const dom = (deps.registry ?? getRegistry()).domain(filters.domain);
    allowedTopics = flatten(dom.taxonomy.topics);
    topicList = allowedTopics.join(", ");
  } catch {
    // unknown domain: no topic vocabulary
  }

  let parsed: z.infer<typeof ParseSchema> | null = null;
  try {
    const llm = deps.llm ?? (await getLlm());
    const res = await llm.generateObject({
      role: "extract",
      purpose: "analytics.parse_query",
      jurisdiction: filters.jurisdiction,
      domain: filters.domain,
      schema: ParseSchema,
      schemaName: "parsed_query",
      temperature: 0,
      system:
        "Ты разбираешь вопрос юриста к базе судебной практики. Верни JSON. " +
        "features — признаки, от которых зависит исход и которые делят практику на сценарии " +
        "(пороги вроде «>10% площади», роли сторон, ключевые факты), дословно из вопроса. " +
        "topics — только коды из списка. provisions — нормы из вопроса и очевидно применимые к нему (как «ст. 26 218-ФЗ»). " +
        "period — только если период назван в вопросе, иначе null. Не выдумывай то, чего нет в вопросе.",
      prompt: `Список кодов тем: ${topicList || "—"}\n\nВопрос: ${text}`,
    });
    parsed = res.data;
  } catch {
    parsed = null;
  }

  const topics = unique(parsed?.topics ?? []).filter((t) => allowedTopics.includes(t));
  const p = parsed?.period;
  const period = filters.period ?? (p && (p.from || p.to) ? p : undefined);
  const regions = filters.regions ?? (parsed?.regions.length ? parsed.regions : undefined);
  const instances = filters.instances ?? (parsed?.instances.length ? parsed.instances : undefined);
  return {
    text,
    filters: {
      ...filters,
      ...(period ? { period } : {}),
      ...(regions ? { regions } : {}),
      ...(instances ? { instances } : {}),
    },
    features: unique([...base.features, ...(parsed?.features ?? [])]),
    topics,
    provisions: unique([...base.provisions, ...(parsed?.provisions ?? [])]),
  };
}
