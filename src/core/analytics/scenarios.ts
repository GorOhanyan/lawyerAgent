/**
 * Scenario map: the theory (norms, plenum rulings, reviews) via council.union, scenarios seen in the cards
 * themselves, and assignment of every card to exactly one scenario (decision model, `choice`, with "none").
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { schema } from "@/core/db";
import { resolveProvision } from "@/core/ingest/legislation";
import { loadActs, pathCandidates, refFormatOf, selectAct } from "@/core/extract/provisions";
import { council, getLlm } from "@/core/llm";
import type { ParsedQuery } from "@/core/types";
import { getRegistry } from "@/plugins/registry";
import { dbOf, loadCards } from "./cards";
import type { AnalyticsDeps, ScenarioDraft } from "./types";

const assignConcurrency = () => Math.max(1, Number(process.env.SCENARIO_ASSIGN_CONCURRENCY ?? 20) || 20);
/** Below this confidence the assignment counts as "none" (the card lands in the explicit unassigned row, never lost). */
export const MIN_ASSIGN_CONFIDENCE = 0.3;
export const NONE_OPTION = "none";
const MAX_PRACTICE_CARDS = 80;

const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProvisionContext {
  id: string;
  label: string;
  text: string;
}

/** Norms named in the query, as they are in force today (the map is about the current law). */
export async function loadProvisionContext(q: ParsedQuery, deps: AnalyticsDeps): Promise<ProvisionContext[]> {
  if (!q.provisions.length) return [];
  let db;
  try {
    db = dbOf(deps);
  } catch {
    return []; // no database configured: the map is built from the model's knowledge only
  }
  const { jurisdiction, domain } = q.filters;
  const actRows = await loadActs(db, jurisdiction, domain);
  const format = refFormatOf(jurisdiction, deps.registry);
  const today = new Date().toISOString().slice(0, 10);
  const out: ProvisionContext[] = [];
  for (const ref of q.provisions) {
    const [written, article] = /ст\.\s*(\d+(?:\.\d+(?:-\d+(?![\d.]*\d))?)?)\s*/u.exec(ref) ?? [];
    if (!article) continue;
    const part = /ч\.\s*(\d+(?:\.\d+)?)/u.exec(ref)?.[1] ?? null;
    const item = /(?:^|\s)п\.\s*(\d+(?:\.\d+)?)/u.exec(ref)?.[1] ?? null;
    const hint = ref.slice(ref.indexOf(written!) + written!.length);
    const act = selectAct(actRows, hint, format);
    if (!act) continue;
    for (const path of pathCandidates({ article, part, item })) {
      const hit = await resolveProvision({ jurisdiction, actId: act.id, path, date: today }, { db });
      if (!hit) continue;
      if (!out.some((p) => p.id === hit.provisionId)) {
        const [row] = await db
          .select({ label: schema.provisions.label, text: schema.provisions.text })
          .from(schema.provisions)
          .where(eq(schema.provisions.id, hit.provisionId));
        if (row) out.push({ id: hit.provisionId, label: `${row.label} (${act.shortTitle ?? act.title})`, text: row.text.slice(0, 900) });
      }
      break;
    }
  }
  return out;
}

const TheoryItem = z.object({
  title: z.string().min(3),
  description: z.string(),
  /** Norm / plenum / review the scenario follows from. */
  basis: z.string(),
  provision_ids: z.array(z.string()),
});

/**
 * Theoretical scenario map from norms, plenum rulings and reviews. One council member is used per report;
 * theory and practice calls share that model to avoid multiplying latency.
 */
export async function buildScenarioMap(q: ParsedQuery, deps: AnalyticsDeps = {}): Promise<ScenarioDraft[]> {
  const llm = deps.llm ?? (await getLlm());
  let hint = "";
  try {
    hint = (deps.registry ?? getRegistry()).domain(q.filters.domain).prompts.scenarios ?? "";
  } catch {
    // unknown domain: no hints
  }
  const ctx = await loadProvisionContext(q, deps);
  const prompt = [
    "Составь карту ВОЗМОЖНЫХ сценариев по вопросу юриста: все принципиально разные ситуации (развилки по фактам, порогам, ролям сторон, процессуальным основаниям),",
    "в которых суд решает вопрос по-разному, исходя из норм, разъяснений Пленума и обзоров Верховного суда. Включай редкие и граничные сценарии.",
    "Сценарий — это ситуация, а не исход: «Увеличение площади более чем на 10%», а не «Отказано».",
    "title — короткое название; description — по каким признакам сценарий отличается; basis — норма / пункт Пленума / обзор, на которых он основан.",
    "provision_ids — только id из списка норм ниже, если сценарий следует из такой нормы (иначе пустой список).",
    hint ? `Подсказка по направлению: ${hint}` : "",
    "",
    `Вопрос: ${q.text}`,
    `Признаки: ${q.features.join("; ") || "—"}`,
    `Нормы из вопроса: ${q.provisions.join("; ") || "—"}`,
    ctx.length ? `Нормы в действующей редакции:\n${ctx.map((p) => `[${p.id}] ${p.label}: ${p.text}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const known = new Set(ctx.map((p) => p.id));
  const res = await council.union(llm, prompt, TheoryItem, {
    purpose: "analytics.scenario_map",
    jurisdiction: q.filters.jurisdiction,
    domain: q.filters.domain,
    models: llm.models.council.slice(0, 1),
  });
  return res.items.map(({ item }) => ({
    title: item.title.trim(),
    description: item.description.trim(),
    basis: item.basis.trim() || undefined,
    provisionIds: item.provision_ids.filter((id) => UUID.test(id) && known.has(id)),
    origin: "theory" as const,
  }));
}

const PracticeItem = z.object({ title: z.string().min(3), description: z.string() });

/** Scenarios that appear in the retrieved cards themselves (council.union over card summaries). */
export async function discoverScenarios(q: ParsedQuery, summaries: string[], deps: AnalyticsDeps = {}): Promise<ScenarioDraft[]> {
  const items = summaries.filter(Boolean).slice(0, MAX_PRACTICE_CARDS);
  if (items.length === 0) return [];
  const llm = deps.llm ?? (await getLlm());
  const prompt = [
    "Ниже краткие описания найденных судебных дел. Выдели сценарии (типовые ситуации), которые в них встречаются.",
    "Важно: сценарий, встретившийся даже в одном деле, тоже нужно назвать. Ничего не объединяй в «прочие».",
    "title — короткое название ситуации (не исход), description — признаки ситуации.",
    "",
    `Вопрос юриста: ${q.text}`,
    "",
    ...items.map((s, i) => `${i + 1}. ${s.slice(0, 400)}`),
  ].join("\n");
  const res = await council.union(llm, prompt, PracticeItem, {
    purpose: "analytics.scenarios_from_practice",
    jurisdiction: q.filters.jurisdiction,
    domain: q.filters.domain,
    models: llm.models.council.slice(0, 1),
  });
  return res.items.map(({ item }) => ({
    title: item.title.trim(),
    description: item.description.trim(),
    origin: "practice" as const,
  }));
}

/** Theory first; a practice scenario with the same title is the same scenario. Nothing is dropped. */
export function mergeScenarios(...lists: ScenarioDraft[][]): ScenarioDraft[] {
  const seen = new Set<string>();
  const out: ScenarioDraft[] = [];
  for (const d of lists.flat()) {
    const k = norm(d.title);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(d);
  }
  return out;
}

async function pMap<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/**
 * Assigns each card to exactly one scenario via the decision model (`choice` with an explicit "none" option).
 * Returns cardId -> [scenario title]; an empty list means "none" (the card is reported in the unassigned row).
 */
export async function assignScenarios(
  scenarios: ScenarioDraft[],
  cardIds: string[],
  deps: AnalyticsDeps & { q?: ParsedQuery } = {},
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (cardIds.length === 0) return result;
  if (scenarios.length === 0) {
    for (const id of cardIds) result.set(id, []);
    return result;
  }
  const llm = deps.llm ?? (await getLlm());
  const cards = await loadCards(cardIds, deps);
  const byId = new Map(cards.map((c) => [c.cardId, c]));
  const options = [
    ...scenarios.map((s, i) => ({ value: `s${i + 1}`, description: `${s.title}: ${s.description}` })),
    { value: NONE_OPTION, description: "ни один из сценариев не подходит" },
  ];
  await pMap(cardIds, assignConcurrency(), async (cardId) => {
    const card = byId.get(cardId);
    if (!card) {
      result.set(cardId, []);
      return;
    }
    const content = [card.summary, card.factors.length ? `Обстоятельства: ${card.factors.join(", ")}` : ""].filter(Boolean).join("\n");
    try {
      const r = await llm.decide({
        purpose: "analytics.assign_scenario",
        jurisdiction: deps.q?.filters.jurisdiction,
        domain: deps.q?.filters.domain,
        question: {
          type: "choice",
          question: "К какому сценарию относится это дело по фактическим обстоятельствам (не по исходу)? Если ни к одному — none.",
          options,
        },
        content,
        context: deps.q ? `Вопрос юриста: ${deps.q.text}` : undefined,
      });
      const idx = /^s(\d+)$/.exec(r.answer)?.[1];
      const scenario = idx ? scenarios[Number(idx) - 1] : undefined;
      result.set(cardId, scenario && r.p >= MIN_ASSIGN_CONFIDENCE ? [scenario.title] : []);
    } catch {
      result.set(cardId, []); // classifier failure: the card goes to the unassigned row, not out of the report
    }
  });
  return result;
}
