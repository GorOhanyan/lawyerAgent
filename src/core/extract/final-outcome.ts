/** Pure group logic: one dispute = one vote, counted by its final outcome. */
import type { InstanceLevel } from "@/core/types";

/** Authority of an instance for picking the final act; "other" never beats a real instance. */
export const INSTANCE_RANK: Record<InstanceLevel, number> = {
  other: 0,
  first: 1,
  appeal: 2,
  cassation: 3,
  supervisory: 4,
  supreme: 5,
};

/** One court act of a dispute. */
export interface GroupCard {
  id: string;
  domain: string;
  instance: InstanceLevel;
  /** ISO date of the decision. */
  decisionDate: string;
  /** null = not known reliably: the act has no card yet, or its label is pending or disputed. */
  outcome: string | null;
  /** A lawyer found that the act is not a ruling on the merits: it decides nothing. */
  rejected?: boolean;
  /** BaseCaseCard.overturned as read from the decision's own text. */
  extractedOverturned: boolean | null;
}

export interface GroupResult {
  finalOutcome: string | null;
  overturned: Map<string, boolean | null>;
}

export type IsFinal = (domain: string, outcome: string) => boolean;

const byAuthority = (a: GroupCard, b: GroupCard) =>
  INSTANCE_RANK[b.instance] - INSTANCE_RANK[a.instance] ||
  b.decisionDate.localeCompare(a.decisionDate) ||
  a.id.localeCompare(b.id);

/** A remand sets aside every earlier act of its own level and below (of any level if its own level is unknown). */
function setsAside(remand: GroupCard, act: GroupCard): boolean {
  const level = INSTANCE_RANK[remand.instance];
  const other = INSTANCE_RANK[act.instance];
  if (level > 0 && other < level) return act.decisionDate <= remand.decisionDate;
  return (level === 0 || other === level) && act.decisionDate < remand.decisionDate;
}

/**
 * final_outcome: the outcome of the most authoritative act (then the latest one) that still stands.
 * A remand (final: false) does not end the dispute, and the acts it set aside no longer count, so after a remand
 * only the re-hearing can decide. If there is none, or the deciding act has no reliable outcome, the result is
 * null: the database does not tell how the dispute ended.
 *
 * overturned: true if a remand set the act aside or a higher act, not older than it, ended differently; false if
 * the higher acts upheld it; for the top act the text flag is kept. A text flag of true always wins.
 */
export function computeGroup(cards: GroupCard[], isFinal: IsFinal): GroupResult {
  const acts = cards.filter((c) => !c.rejected);
  const remands = new Set(acts.filter((c) => c.outcome !== null && !isFinal(c.domain, c.outcome)));
  const isSetAside = (c: GroupCard) => [...remands].some((r) => r !== c && setsAside(r, c));
  const standing = acts.filter((c) => !remands.has(c) && !isSetAside(c)).sort(byAuthority);

  const overturned = new Map<string, boolean | null>();
  for (const c of cards) {
    const higher = acts.filter(
      (h) => h.outcome !== null && INSTANCE_RANK[h.instance] > INSTANCE_RANK[c.instance] && h.decisionDate >= c.decisionDate,
    );
    let derived: boolean | null = null;
    if (isSetAside(c)) derived = true;
    else if (c.outcome !== null && higher.length > 0) derived = higher.some((h) => h.outcome !== c.outcome);
    overturned.set(c.id, c.extractedOverturned === true || derived === true ? true : (derived ?? c.extractedOverturned));
  }
  return { finalOutcome: standing[0]?.outcome ?? null, overturned };
}

/** A decision of a case group with its cards (none if it has not been extracted yet). */
export interface GroupDecision {
  id: string;
  domain: string;
  instance: InstanceLevel;
  decisionDate: string;
  /** Id of the decision this row copies: one text stored in several domains (see upsertDecision). */
  copyOf: string | null;
  cards: { id: string; outcome: string | null; labelStatus: string; extractedOverturned: boolean | null }[];
}

/** Only labels that may vote are trusted; a provisional outcome must not reach the shares through another instance. */
const RELIABLE_LABELS = new Set(["agreed", "human_verified"]);

const toActs = (d: GroupDecision): GroupCard[] => {
  const base = { domain: d.domain, instance: d.instance, decisionDate: d.decisionDate };
  if (d.cards.length === 0) return [{ ...base, id: d.id, outcome: null, extractedOverturned: null }];
  return d.cards.map((c) => ({
    ...base,
    id: c.id,
    outcome: RELIABLE_LABELS.has(c.labelStatus) ? c.outcome : null,
    rejected: c.labelStatus === "rejected",
    extractedOverturned: c.extractedOverturned,
  }));
};

/**
 * Final outcome and overturned flag of every card of a group. Statistics are kept per domain, so each domain of the
 * group is resolved on its own; an act stored in several domains is counted once, by the copy of that domain.
 */
export function resolveGroup(
  decisions: GroupDecision[],
  isFinal: IsFinal,
): Map<string, { finalOutcome: string | null; overturned: boolean | null }> {
  const out = new Map<string, { finalOutcome: string | null; overturned: boolean | null }>();
  for (const domain of new Set(decisions.filter((d) => d.cards.length > 0).map((d) => d.domain))) {
    const byText = new Map<string, GroupDecision>();
    const preference = (d: GroupDecision) => (d.domain === domain ? 2 : d.cards.length > 0 ? 1 : 0);
    for (const d of decisions) {
      const key = d.copyOf ?? d.id;
      const known = byText.get(key);
      if (!known || preference(d) > preference(known)) byText.set(key, d);
    }
    const { finalOutcome, overturned } = computeGroup([...byText.values()].flatMap(toActs), isFinal);
    for (const d of decisions) {
      if (d.domain !== domain) continue;
      for (const c of d.cards) out.set(c.id, { finalOutcome, overturned: overturned.get(c.id) ?? null });
    }
  }
  return out;
}
