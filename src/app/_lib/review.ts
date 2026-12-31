/** Manual review of disputed outcome labels (review_queue -> label_status human_verified). */
import { and, desc, eq, inArray } from "drizzle-orm";
import { dbOf } from "@/core/analytics";
import { schema } from "@/core/db";
import type { LabelerVote } from "@/core/db/schema";
import { computeFinalOutcome } from "@/core/extract";
import type { AnalyticsDeps } from "@/core/analytics";
import { getRegistry } from "@/plugins/registry";

/** Queue reasons that are resolved by a human choosing the outcome. */
export const OUTCOME_REVIEW_REASONS = ["outcome_disagreement", "outcome_low_confidence"] as const;
const EXCERPT_CHARS = 4000;

export interface ReviewItem {
  id: string;
  reason: string;
  created_at: string;
  card_id: string;
  provisional_outcome: string | null;
  votes: LabelerVote[];
  summary: string | null;
  jurisdiction: string;
  domain: string;
  outcomes: { code: string; label: string }[];
  decision: { id: string; court: string; case_number: string; decision_date: string; url: string | null; excerpt: string; truncated: boolean };
}

export async function listReviewItems(deps: AnalyticsDeps = {}, filter: { jurisdiction?: string; domain?: string } = {}): Promise<ReviewItem[]> {
  const registry = deps.registry ?? getRegistry();
  const { reviewQueue: rq, caseCards: cc, decisions: d } = schema;
  const where = [eq(rq.status, "open"), inArray(rq.reason, [...OUTCOME_REVIEW_REASONS])];
  if (filter.jurisdiction) where.push(eq(rq.jurisdiction, filter.jurisdiction));
  if (filter.domain) where.push(eq(rq.domain, filter.domain));
  const rows = await dbOf(deps)
    .select({ item: rq, card: cc, decision: d })
    .from(rq)
    .innerJoin(cc, eq(cc.id, rq.cardId))
    .innerJoin(d, eq(d.id, cc.decisionId))
    .where(and(...where))
    .orderBy(desc(rq.createdAt));
  return rows.map(({ item, card, decision }) => {
    let outcomes: ReviewItem["outcomes"] = [];
    try {
      outcomes = registry.domain(item.domain).outcomes.outcomes.map((o) => ({ code: o.code, label: o.label }));
    } catch {
      /* domain plugin removed: the page shows the item without choices */
    }
    const payloadVotes = item.payload.votes;
    return {
      id: item.id,
      reason: item.reason,
      created_at: item.createdAt.toISOString(),
      card_id: card.id,
      provisional_outcome: typeof item.payload.provisionalOutcome === "string" ? item.payload.provisionalOutcome : card.outcome,
      votes: card.labelerVotes.length ? card.labelerVotes : ((Array.isArray(payloadVotes) ? payloadVotes : []) as LabelerVote[]),
      summary: typeof card.data.summary === "string" ? card.data.summary : null,
      jurisdiction: item.jurisdiction,
      domain: item.domain,
      outcomes,
      decision: {
        id: decision.id,
        court: decision.court,
        case_number: decision.caseNumber,
        decision_date: decision.decisionDate,
        url: decision.url,
        excerpt: decision.text.slice(0, EXCERPT_CHARS),
        truncated: decision.text.length > EXCERPT_CHARS,
      },
    };
  });
}

export class ReviewError extends Error {
  constructor(
    readonly code: "not_found" | "already_resolved" | "invalid_outcome",
    message: string,
  ) {
    super(message);
  }
}

export type ReviewDecision = { action: "confirm"; outcome: string } | { action: "reject" };

/**
 * A human decides: `confirm` stores the chosen outcome with label_status human_verified, `reject` marks the
 * card invalid (excluded from statistics). Every open outcome item of the card is closed, and final_outcome
 * of the case group is recomputed in code.
 */
export async function resolveReviewItem(
  args: { itemId: string; decision: ReviewDecision; reviewer?: string; note?: string },
  deps: AnalyticsDeps = {},
): Promise<{ cardId: string; labelStatus: "human_verified" | "rejected"; finalOutcome: string | null }> {
  const db = dbOf(deps);
  const registry = deps.registry ?? getRegistry();
  const { reviewQueue: rq, caseCards: cc, decisions: d } = schema;
  const [row] = await db
    .select({ item: rq, card: cc, groupId: d.caseGroupId, decisionId: d.id })
    .from(rq)
    .innerJoin(cc, eq(cc.id, rq.cardId))
    .innerJoin(d, eq(d.id, cc.decisionId))
    .where(eq(rq.id, args.itemId));
  if (!row) throw new ReviewError("not_found", "Элемент очереди не найден");
  if (row.item.status === "resolved" || row.item.status === "dismissed") throw new ReviewError("already_resolved", "Элемент уже обработан");
  const { card } = row;

  if (args.decision.action === "confirm") {
    const codes = registry.domain(card.domain).outcomes.outcomes.map((o) => o.code);
    if (!codes.includes(args.decision.outcome)) throw new ReviewError("invalid_outcome", `Исход «${args.decision.outcome}» не входит в справочник направления`);
  }
  const confirm = args.decision.action === "confirm" ? args.decision.outcome : null;
  const now = new Date();

  await db.transaction(async (tx) => {
    await tx
      .update(cc)
      .set(
        confirm
          ? { outcome: confirm, labelStatus: "human_verified", data: { ...card.data, outcome: confirm }, updatedAt: now }
          : { labelStatus: "rejected", updatedAt: now },
      )
      .where(eq(cc.id, card.id));
    await tx
      .update(rq)
      .set({
        status: confirm ? "resolved" : "dismissed",
        resolvedAt: now,
        assignee: args.reviewer ?? null,
        resolution: { action: args.decision.action, outcome: confirm, previous_outcome: card.outcome, reviewer: args.reviewer ?? null, note: args.note ?? null },
      })
      .where(and(eq(rq.cardId, card.id), inArray(rq.status, ["open", "in_progress"]), inArray(rq.reason, [...OUTCOME_REVIEW_REASONS])));
  });

  const finalOutcome = await computeFinalOutcome(card.caseGroupId ?? row.groupId ?? row.decisionId, { db, registry });
  return { cardId: card.id, labelStatus: confirm ? "human_verified" : "rejected", finalOutcome };
}
