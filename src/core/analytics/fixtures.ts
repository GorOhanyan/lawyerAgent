/** Test fixture: synthetic cards with KNOWN shares on PGlite. Not imported by production code. */
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import type { ExtractDb } from "@/core/extract";
import { createTestDb } from "@/core/ingest/practice/testing";
import { MockProvider, testModels, type MockReply } from "@/core/llm/testing";
import type { ParsedQuery } from "@/core/types";
import { getRegistry } from "@/plugins/registry";

export const J = "ru";
export const D = "civil/land";
export const T_A = "Увеличение площади более чем на 10%";
export const T_B = "Увеличение площади не более чем на 10%";
export const T_C = "Раздел участка без согласия смежника";
export const QUESTION = "Можно ли уточнить границы участка, если площадь увеличивается более чем на 10% (ст. 26 218-ФЗ)?";

export interface Seed {
  db: ExtractDb;
  close: () => Promise<void>;
  /** decisions.id of every decision, by key. */
  decisions: Record<string, string>;
  cards: Record<string, string>;
  /** Quote that is verbatim in the first decision's text. */
  quote: { decision: string; text: string; offset: number };
}

interface Spec {
  key: string;
  marker: "A" | "B" | "Z";
  group: string;
  instance?: "first" | "appeal";
  outcome: string;
  finalOutcome: string;
  status?: "agreed" | "disputed";
  factor?: string;
}

/**
 * Scenario A ("> 10%"): groups g1..g6 -> denied x4 (g1 has two instances: first granted, appeal denied), granted x2.
 *   plus a DISPUTED card (group g7, denied) that must stay out of the shares.
 * Scenario B ("<= 10%"): one group g8 -> granted (rare position, n=1).
 * Marker Z: group g9 fits no scenario (-> unassigned row).
 * T_C: theory only, no cases (-> uncovered).
 */
const SPECS: Spec[] = [
  { key: "g1a", marker: "A", group: "g1", instance: "first", outcome: "granted", finalOutcome: "denied", factor: "boundary_agreed" },
  { key: "g1b", marker: "A", group: "g1", instance: "appeal", outcome: "denied", finalOutcome: "denied", factor: "boundary_agreed" },
  { key: "g2", marker: "A", group: "g2", outcome: "denied", finalOutcome: "denied", factor: "boundary_agreed" },
  { key: "g3", marker: "A", group: "g3", outcome: "denied", finalOutcome: "denied" },
  { key: "g4", marker: "A", group: "g4", outcome: "denied", finalOutcome: "denied" },
  { key: "g5", marker: "A", group: "g5", outcome: "granted", finalOutcome: "granted", factor: "boundary_agreed" },
  { key: "g6", marker: "A", group: "g6", outcome: "granted", finalOutcome: "granted" },
  { key: "g7", marker: "A", group: "g7", outcome: "denied", finalOutcome: "denied", status: "disputed" },
  { key: "g8", marker: "B", group: "g8", outcome: "granted", finalOutcome: "granted" },
  { key: "g9", marker: "Z", group: "g9", outcome: "denied", finalOutcome: "denied" },
];

export const QUOTE = "Граница участка согласована со смежным землепользователем";

export async function seedCards(): Promise<Seed> {
  const { db: raw, close } = await createTestDb();
  const db = raw as unknown as ExtractDb;
  await syncPlugins(raw as never, getRegistry());
  const groups = new Map<string, string>();
  const decisions: Record<string, string> = {};
  const cards: Record<string, string> = {};
  let quote: Seed["quote"] | undefined;
  let n = 0;
  for (const s of SPECS) {
    n++;
    const text = `РЕШЕНИЕ ${s.key}. Суд установил: ${QUOTE}, площадь изменилась. Иск ${s.outcome}.`;
    if (!groups.has(s.group)) groups.set(s.group, crypto.randomUUID());
    const [d] = await db
      .insert(schema.decisions)
      .values({
        jurisdiction: J, domain: D, court: `Суд ${s.key}`, instance: s.instance ?? "first",
        decisionDate: `2022-0${(n % 9) + 1}-15`, caseNumber: `2-${n}/2022`, text,
        region: n % 2 ? "Москва" : "Тверь", url: `https://example.org/${s.key}`,
        contentHash: `h-${s.key}`, ftsConfig: "russian", caseGroupId: groups.get(s.group)!,
      })
      .returning();
    const [c] = await db
      .insert(schema.caseCards)
      .values({
        decisionId: d!.id, caseGroupId: groups.get(s.group)!, jurisdiction: J, domain: D,
        data: { summary: `Фабула [${s.marker}] дело ${s.key}` },
        outcome: s.outcome, finalOutcome: s.finalOutcome, labelStatus: s.status ?? "agreed",
      })
      .returning();
    decisions[s.key] = d!.id;
    cards[s.key] = c!.id;
    if (s.factor) {
      const start = text.indexOf(QUOTE);
      await db.insert(schema.cardFactors).values({
        cardId: c!.id, jurisdiction: J, domain: D, factor: s.factor, label: "Граница согласована",
        quote: QUOTE, startOffset: start, endOffset: start + QUOTE.length,
      });
      quote ??= { decision: d!.id, text: QUOTE, offset: start };
    }
  }
  return { db, close, decisions, cards, quote: quote! };
}

export const parsedQuery = (): ParsedQuery => ({
  text: QUESTION,
  filters: { jurisdiction: J, domain: D },
  features: [">10% площади"],
  topics: [],
  provisions: [],
});

const [m1, m2, m3] = testModels.council as [string, string, string];

const lastUser = (req: { messages: { role: string; content: string }[] }) => req.messages.filter((m) => m.role === "user").at(-1)!.content;

/** Replies for the full pipeline; override per model to change behavior. */
export function pipelineProvider(over: Record<string, MockReply | MockReply[]> = {}): MockProvider {
  const union: MockReply = (req) => {
    const p = lastUser(req);
    if (p.includes("Review the draft strictly")) return { issues: [] };
    if (p.includes("ВОЗМОЖНЫХ")) {
      return {
        items: [T_A, T_B, T_C].map((title) => ({ title, description: `Признаки: ${title}`, basis: "п. 32 ч. 1 ст. 26 218-ФЗ", provision_ids: [] })),
      };
    }
    return { items: [{ title: T_A, description: "Площадь выросла более чем на 10%" }] };
  };
  const noIssues: MockReply = { issues: [] };
  return new MockProvider({
    [m1]: union,
    [m2]: [union],
    [m3]: union,
    [testModels.decision]: (req) => {
      const p = lastUser(req);
      const answer = p.includes("[A]") ? "s1" : p.includes("[B]") ? "s2" : "none";
      return { answer, p: 0.9 };
    },
    [testModels.synth]: faithfulSynth,
    [testModels.critic]: noIssues,
    ...over,
  });
}

/** A synth that copies the given claims verbatim (what a well-behaved model does). */
export function faithfulSynth(req: { messages: { role: string; content: string }[] }): string {
  if (req.messages.some((m) => m.role === "system" && m.content.includes("правовое заключение"))) {
    return "По смыслу приведённых норм возможен осторожный вывод; необходимо проверить обстоятельства и доказательства по конкретному спору.";
  }
  const claims = [...lastUser(req).matchAll(/^\[C(\d+)\] (.+)$/gm)].map((m) => ({ id: m[1]!, text: m[2]! }));
  return claims.slice(0, 2).map((c) => `${c.text} [C${c.id}]`).join(" ");
}
