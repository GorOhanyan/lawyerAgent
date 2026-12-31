/**
 * Full recomputation of what is derived from the stored decisions: case numbers, dispute groups, final outcomes.
 * Needed after the rules behind them have changed; a normal import keeps them up to date by itself.
 * No network, no LLM. Everything is planned in memory first, so a dry run only reads.
 */
import { eq, sql } from "drizzle-orm";
import { schema } from "@/core/db";
import { finalityOf, resolveGroup, type GroupDecision } from "@/core/extract";
import type { CaseNumberFormat } from "@/plugins/registry";
import { groupHead, openingText, planGroups, relatedNumbers, type LinkRow } from "./link";
import { depDb, depRegistry, type IngestDeps } from "./store";

const { decisions, caseCards } = schema;

/** First characters of the text where a decision prints its own number. */
const HEAD_CHARS = 600;

export interface RegroupReport {
  decisions: number;
  cards: number;
  /** Number of disputes before and after. */
  disputes: { before: number; after: number };
  /** Case numbers that had lost their beginning. */
  numbers: { decisionId: string; from: string; to: string }[];
  /** Decisions whose list of related numbers changed. */
  related: number;
  /** Decisions that moved to another group. */
  groups: { decisionId: string; from: string | null; to: string }[];
  finalOutcomes: { cardId: string; decisionId: string; from: string | null; to: string | null }[];
  /** Cards with any change: group, final outcome or overturned flag. */
  cardsUpdated: number;
}

/**
 * Recomputes a jurisdiction and reports every change. Idempotent: only rows that differ are written, all in one
 * transaction. With `dry` nothing is written.
 */
export async function regroup(args: { jurisdiction: string; dry?: boolean }, deps?: IngestDeps): Promise<RegroupReport> {
  const db = depDb(deps);
  const registry = depRegistry(deps);
  const format = registry.jurisdiction(args.jurisdiction).manifest.caseNumber;

  const stored = await db
    .select({
      id: decisions.id,
      domain: decisions.domain,
      court: decisions.court,
      instance: decisions.instance,
      decisionDate: decisions.decisionDate,
      caseNumber: decisions.caseNumber,
      normalized: decisions.caseNumberNormalized,
      group: decisions.caseGroupId,
      related: sql<unknown>`${decisions.metadata}->'relatedCaseNumbers'`,
      title: sql<string | null>`${decisions.metadata}->>'title'`,
      copyOf: sql<string | null>`${decisions.metadata}->>'copyOf'`,
      head: sql<string>`left(${decisions.text}, ${HEAD_CHARS})`,
      opening: openingText,
    })
    .from(decisions)
    .where(eq(decisions.jurisdiction, args.jurisdiction));
  const cards = await db
    .select({
      id: caseCards.id,
      decisionId: caseCards.decisionId,
      group: caseCards.caseGroupId,
      outcome: caseCards.outcome,
      finalOutcome: caseCards.finalOutcome,
      overturned: caseCards.overturned,
      labelStatus: caseCards.labelStatus,
      extracted: sql<unknown>`${caseCards.data}->'overturned'`,
    })
    .from(caseCards)
    .where(eq(caseCards.jurisdiction, args.jurisdiction));

  // 1. numbers
  const fixed = stored.map((d) => {
    const caseNumber = format.recover?.(d.caseNumber, d.title ?? undefined, d.head) ?? d.caseNumber;
    const truncated = caseNumber !== d.caseNumber && format.normalize(caseNumber) !== format.normalize(d.caseNumber);
    return {
      ...d,
      to: {
        caseNumber: truncated ? caseNumber : d.caseNumber,
        normalized: format.normalize(caseNumber),
        related: repairRelated(d.related, format, d.title ?? "", d.head),
      },
    };
  });
  const changedRelated = fixed.filter((d) => JSON.stringify(d.to.related) !== JSON.stringify(d.related));
  const changedNumbers = fixed.filter((d) => d.to.caseNumber !== d.caseNumber);

  // 2. groups
  const rows: LinkRow[] = fixed.map((d) => ({
    id: d.id,
    number: d.to.normalized,
    related: relatedNumbers(d.to.related, d.to.normalized, format.normalize),
    date: d.decisionDate,
    instance: d.instance,
    court: d.court,
    group: d.group,
    opening: d.opening,
  }));
  const planned = planGroups(rows, format).map((members) => ({ head: groupHead(members).id, members }));
  const groupOf = new Map(planned.flatMap((g) => g.members.map((m) => [m.id, g.head] as const)));

  // 3. final outcomes
  const cardsOf = new Map<string, GroupDecision["cards"]>();
  for (const c of cards) {
    const extractedOverturned = typeof c.extracted === "boolean" ? c.extracted : null;
    cardsOf.set(c.decisionId, [...(cardsOf.get(c.decisionId) ?? []), { ...c, extractedOverturned }]);
  }
  const decisionById = new Map(stored.map((d) => [d.id, d]));
  const isFinal = finalityOf(registry);
  const resolved = new Map(
    planned.flatMap((g) => [
      ...resolveGroup(g.members.map((m) => ({ ...decisionById.get(m.id)!, cards: cardsOf.get(m.id) ?? [] })), isFinal),
    ]),
  );
  const changedCards = cards.flatMap((c) => {
    const to = { caseGroupId: groupOf.get(c.decisionId)!, ...resolved.get(c.id)! };
    const same = to.caseGroupId === c.group && to.finalOutcome === c.finalOutcome && to.overturned === c.overturned;
    return same ? [] : [{ card: c, to }];
  });
  const changedGroups = stored.filter((d) => groupOf.get(d.id) !== d.group);

  if (!args.dry) {
    await db.transaction(async (tx) => {
      for (const d of fixed) {
        const related = d.to.related;
        const relatedChanged = changedRelated.includes(d);
        const caseGroupId = groupOf.get(d.id)!;
        if (d.to.caseNumber === d.caseNumber && d.to.normalized === d.normalized && caseGroupId === d.group && !relatedChanged) continue;
        await tx
          .update(decisions)
          .set({
            caseNumber: d.to.caseNumber,
            caseNumberNormalized: d.to.normalized,
            caseGroupId,
            ...(relatedChanged ? { metadata: sql`${decisions.metadata} || ${JSON.stringify({ relatedCaseNumbers: related })}::jsonb` } : {}),
          })
          .where(eq(decisions.id, d.id));
      }
      for (const { card, to } of changedCards) {
        await tx.update(caseCards).set({ ...to, updatedAt: new Date() }).where(eq(caseCards.id, card.id));
      }
    });
  }

  return {
    decisions: stored.length,
    cards: cards.length,
    disputes: { before: new Set(stored.map((d) => d.group ?? d.id)).size, after: planned.length },
    numbers: changedNumbers.map((d) => ({ decisionId: d.id, from: d.caseNumber, to: d.to.caseNumber })),
    related: changedRelated.length,
    groups: changedGroups.map((d) => ({ decisionId: d.id, from: d.group, to: groupOf.get(d.id)! })),
    finalOutcomes: changedCards
      .filter(({ card, to }) => card.finalOutcome !== to.finalOutcome)
      .map(({ card, to }) => ({ cardId: card.id, decisionId: card.decisionId, from: card.finalOutcome, to: to.finalOutcome })),
    cardsUpdated: changedCards.length,
  };
}

/** Restores truncated related numbers. A number that the decision also prints on its own is not a truncated one. */
function repairRelated(related: unknown, format: CaseNumberFormat, title: string, head: string): unknown {
  if (!format.recover || !Array.isArray(related)) return related;
  const pattern = new RegExp(format.patterns.map((p) => `(?:${p})`).join("|"), "g");
  const printed = new Set([...`${title}\n${head}`.matchAll(pattern)].map((m) => format.normalize(m[0])));
  return related.map((n: unknown) => (typeof n !== "string" || printed.has(format.normalize(n)) ? n : format.recover!(n, title, head)));
}
