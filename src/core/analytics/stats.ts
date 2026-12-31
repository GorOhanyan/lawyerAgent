/** Statistics in code: Wilson interval, shares, factor frequencies. No LLM is involved. */
import type { FactorStat, OutcomeShare } from "@/core/types";
import type { CardForStats, ExclusionStats } from "./types";

/** Wilson score interval for k successes out of n (z = 1.96 by default). */
export function wilsonInterval(k: number, n: number, z = 1.96): { low: number; high: number } {
  if (!Number.isFinite(k) || !Number.isFinite(n) || k < 0 || n < 0 || k > n) {
    throw new RangeError(`wilsonInterval: invalid k=${k}, n=${n}`);
  }
  if (n === 0) return { low: 0, high: 1 };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return { low: clamp(center - half), high: clamp(center + half) };
}

const NON_VOTING = new Set(["disputed", "pending", "rejected"]);

/** One vote per case group: its final outcome (majority of the group's cards if they disagree). */
export interface GroupVote {
  groupId: string;
  outcome: string;
  factors: Set<string>;
  cardIds: string[];
}

function mostFrequent(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
}

/** Drops cards that must not vote, merges case-group instances. Counts every exclusion. */
export function groupVotes(cards: CardForStats[]): { votes: GroupVote[]; excluded: Omit<ExclusionStats, "badQuotes"> } {
  const excluded = { disputed: 0, pending: 0, rejected: 0, noOutcome: 0, mergedInstances: 0 };
  const byGroup = new Map<string, CardForStats[]>();
  const seenCards = new Set<string>();
  for (const c of cards) {
    if (seenCards.has(c.cardId)) continue;
    seenCards.add(c.cardId);
    if (c.labelStatus && NON_VOTING.has(c.labelStatus)) {
      excluded[c.labelStatus as "disputed" | "pending" | "rejected"]++;
      continue;
    }
    if (!c.finalOutcome) {
      excluded.noOutcome++;
      continue;
    }
    const key = c.caseGroupId || c.decisionId;
    byGroup.set(key, [...(byGroup.get(key) ?? []), c]);
  }
  const votes: GroupVote[] = [];
  for (const [groupId, group] of byGroup) {
    excluded.mergedInstances += group.length - 1;
    votes.push({
      groupId,
      outcome: mostFrequent(group.map((c) => c.finalOutcome!)),
      factors: new Set(group.flatMap((c) => c.factors)),
      cardIds: group.map((c) => c.cardId),
    });
  }
  return { votes, excluded };
}

function sharesOf(outcomes: string[], outcomeCodes: string[]): OutcomeShare[] {
  const counts = new Map<string, number>();
  for (const o of outcomes) counts.set(o, (counts.get(o) ?? 0) + 1);
  const n = outcomes.length;
  // Known codes first (taxonomy order), then any observed code that is not in the list: nothing is dropped.
  const unknown = [...counts.keys()].filter((c) => !outcomeCodes.includes(c)).sort();
  return [...outcomeCodes, ...unknown]
    .filter((code) => (counts.get(code) ?? 0) > 0)
    .map((code) => {
      const k = counts.get(code)!;
      const { low, high } = wilsonInterval(k, n);
      return { label: code, share: k / n, ci_low: low, ci_high: high, n: k };
    });
}

/** One case group = one vote by final outcome; disputed / pending cards do not vote. */
export function outcomeShares(cards: CardForStats[], outcomeCodes: string[]): OutcomeShare[] {
  return sharesOf(groupVotes(cards).votes.map((v) => v.outcome), outcomeCodes);
}

/** Factor frequency among voting case groups and the outcome distribution among cases with the factor. */
export function factorStats(
  cards: CardForStats[],
  outcomeCodes: string[],
  labels: Record<string, string> = {},
): FactorStat[] {
  const { votes } = groupVotes(cards);
  const byFactor = new Map<string, string[]>();
  for (const v of votes) {
    for (const f of v.factors) byFactor.set(f, [...(byFactor.get(f) ?? []), v.outcome]);
  }
  return [...byFactor.entries()]
    .map(([factor, outcomes]) => ({
      factor,
      label: labels[factor] ?? factor,
      n: outcomes.length,
      share: votes.length ? outcomes.length / votes.length : 0,
      outcomes: sharesOf(outcomes, outcomeCodes),
    }))
    .sort((a, b) => b.n - a.n || a.factor.localeCompare(b.factor));
}
