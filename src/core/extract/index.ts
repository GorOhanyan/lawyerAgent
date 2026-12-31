/**
 * Case card extraction (LLM_EXTRACT_MODEL), outcome labeling by the council (council.vote),
 * review queue on disagreement.
 *
 * Flow of extractCard: extract (one model) -> verify quotes against decisions.text -> resolve norms
 * (edition on the decision date) -> store card + factors + provisions -> labelOutcome (council vote)
 * -> computeFinalOutcome for the case group.
 *
 * All functions take an optional last `deps` argument (db / llm / registry) for tests and workers;
 * defaults are the app's shared instances.
 */
import { and, eq, isNull, notInArray, or, sql } from "drizzle-orm";
import { getDb, schema } from "@/core/db";
import type { LabelerVote } from "@/core/db/schema";
import type { LegislationDb } from "@/core/ingest/legislation";
import { council, CouncilUnavailableError, getLlm, type LlmClient } from "@/core/llm";
import type { CardFactor, BaseCaseCard } from "@/core/types";
import { getRegistry, type PluginRegistry } from "@/plugins/registry";
import { resolveGroup, type GroupDecision, type IsFinal } from "./final-outcome";
import { buildExtractPrompt, buildOutcomePrompt, EXTRACT_SYSTEM, OUTCOME_SYSTEM } from "./prompts";
import { resolveProvisions } from "./provisions";
import { locateQuote } from "./quotes";
import {
  CARD_SCHEMA_VERSION,
  LOW_CONFIDENCE,
  extractionSchema,
  fullCardSchema,
  normalizeTopics,
  outcomeVoteSchema,
  type RawFactor,
} from "./schema";

export { verifyQuote, locateQuote, MIN_QUOTE_CHARS } from "./quotes";
export { computeGroup, resolveGroup, INSTANCE_RANK, type GroupDecision } from "./final-outcome";
export { relinkProvisions, type LinkChange, type RelinkReport } from "./relink";
export { CARD_SCHEMA_VERSION, LOW_CONFIDENCE, fullCardSchema } from "./schema";

const { caseCards, cardFactors, cardProvisions, decisions, reviewQueue } = schema;

/** Any drizzle Postgres database (node-postgres in prod, PGlite in tests). */
export type ExtractDb = LegislationDb;

export interface ExtractDeps {
  db?: ExtractDb;
  llm?: LlmClient;
  registry?: PluginRegistry;
  /** Outcome voters; default: the whole council (LLM_COUNCIL_MODELS). */
  labelerModels?: string[];
}

export interface ExtractCardResult {
  cardId: string;
  card: BaseCaseCard & Record<string, unknown>;
  /** "rejected" / "human_verified" only when extraction was skipped (see `skipped`). */
  labelStatus: "agreed" | "disputed" | "rejected" | "human_verified";
  /** Set when the card is a lawyer's end-state (rejected / verified in /review): the lawyer's decision was kept. */
  skipped?: "rejected" | "human_verified";
  /** The card was labeled, but a council member is set up wrong: do not go on to other cards. */
  setupProblem?: string;
  costUsd: number | null;
  /** Dropped quotes, unresolved norms, unknown topics. Also stored in case_cards.data.warnings. */
  warnings?: string[];
}

/** Label statuses only a lawyer sets (in /review); the pipeline never overwrites them. */
const LAWYER_STATUSES: ("human_verified" | "rejected")[] = ["human_verified", "rejected"];

const dbOf = (deps: ExtractDeps): ExtractDb => deps.db ?? (getDb() as unknown as ExtractDb);
const addCost = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));

/** Extracts a card for a decision, validates quotes/offsets, stores case_cards + card_factors + card_provisions. */
export async function extractCard(decisionId: string, deps: ExtractDeps = {}): Promise<ExtractCardResult> {
  const db = dbOf(deps);
  const registry = deps.registry ?? getRegistry();
  const llm = deps.llm ?? (await getLlm());

  const [dec] = await db.select().from(decisions).where(eq(decisions.id, decisionId));
  if (!dec) throw new Error(`extractCard: decision ${decisionId} not found`);
  const domain = registry.domain(dec.domain);

  // A lawyer's decision in /review is an end-state: never overwrite or re-label it.
  const locked = await lawyerCard(db, decisionId);
  if (locked) return keptCard(locked, null);

  const extracted = await llm.generateObject({
    role: "extract",
    schema: extractionSchema(domain.cardSchema),
    schemaName: "case_card",
    system: EXTRACT_SYSTEM,
    prompt: buildExtractPrompt(domain, dec.text),
    purpose: "extract.card",
    jurisdiction: dec.jurisdiction,
    domain: dec.domain,
  });
  const raw = extracted.data;
  const warnings: string[] = [];

  const topics = normalizeTopics(raw.topics, domain.taxonomy, warnings);
  const factors = verifyFactors(dec.text, raw.factors, warnings);
  const provisions = await resolveProvisions({
    db,
    jurisdiction: dec.jurisdiction,
    domain: dec.domain,
    date: dec.decisionDate,
    text: dec.text,
    refs: raw.provisions,
    warnings,
    registry,
  });

  const data = {
    ...domain.cardSchema.parse(raw), // domain extension only (strips the base keys)
    topics,
    summary: raw.summary,
    claims: raw.claims,
    outcome: null as string | null, // set by labelOutcome
    factors,
    provisions: provisions.map((p) => p.ref),
    overturned: raw.overturned,
    warnings,
  };

  const cardId = await db.transaction(async (tx) => {
    // read again: an import may have regrouped the decision while the model was working
    const [current] = await tx.select({ group: decisions.caseGroupId }).from(decisions).where(eq(decisions.id, dec.id));
    const caseGroupId = current?.group ?? dec.id;
    const values = {
      decisionId: dec.id,
      caseGroupId,
      jurisdiction: dec.jurisdiction,
      domain: dec.domain,
      data,
      outcome: null,
      finalOutcome: null,
      overturned: raw.overturned,
      topics,
      labelStatus: "pending" as const,
      labelerVotes: [],
      schemaVersion: CARD_SCHEMA_VERSION,
      extractorModel: extracted.model,
    };
    const [row] = await tx
      .insert(caseCards)
      .values(values)
      .onConflictDoUpdate({
        target: [caseCards.decisionId, caseCards.schemaVersion],
        set: { ...values, updatedAt: new Date() },
        // a lawyer may have decided while the model was working
        setWhere: notInArray(caseCards.labelStatus, LAWYER_STATUSES),
      })
      .returning({ id: caseCards.id });
    if (!row) return null;
    const id = row.id;
    await tx.delete(cardFactors).where(eq(cardFactors.cardId, id));
    await tx.delete(cardProvisions).where(eq(cardProvisions.cardId, id));
    if (factors.length) {
      await tx.insert(cardFactors).values(
        factors.map((f) => ({
          cardId: id,
          jurisdiction: dec.jurisdiction,
          domain: dec.domain,
          factor: f.factor,
          label: f.label ?? null,
          direction: f.direction ?? null,
          quote: f.quote,
          startOffset: f.start_offset,
          endOffset: f.end_offset,
          quoteVerified: true, // located by code: text.slice(start, end) === quote
        })),
      );
    }
    if (provisions.length) {
      await tx.insert(cardProvisions).values(
        provisions.map((p) => ({
          cardId: id,
          jurisdiction: dec.jurisdiction,
          provisionId: p.ref.provision_id ?? null,
          rawRef: p.ref.raw_ref,
          quote: p.ref.quote ?? null,
          startOffset: p.ref.start_offset ?? null,
          endOffset: p.ref.end_offset ?? null,
          changedSince: p.changedSince,
        })),
      );
    }
    return id;
  });

  if (!cardId) return keptCard((await lawyerCard(db, decisionId))!, extracted.costUsd);

  const label = await labelCard(cardId, deps);
  if (label.skipped) {
    const [row] = await db.select().from(caseCards).where(eq(caseCards.id, cardId));
    return keptCard(row!, addCost(extracted.costUsd, label.costUsd));
  }
  const card = fullCardSchema(domain.cardSchema).safeParse({ ...data, outcome: label.outcome ?? "" });
  return {
    cardId,
    card: (card.success ? card.data : { ...data, outcome: label.outcome ?? "" }) as ExtractCardResult["card"],
    labelStatus: label.needsReview ? "disputed" : "agreed",
    costUsd: addCost(extracted.costUsd, label.costUsd),
    warnings,
    ...(label.setupProblem ? { setupProblem: label.setupProblem } : {}),
  };
}

type CardRow = typeof caseCards.$inferSelect;

/** The card of the decision that a lawyer has settled: rejected (any schema version) or verified (the current one). */
async function lawyerCard(db: ExtractDb, decisionId: string): Promise<CardRow | undefined> {
  const cards = await db.select().from(caseCards).where(eq(caseCards.decisionId, decisionId));
  return (
    cards.find((c) => c.labelStatus === "rejected") ??
    cards.find((c) => c.labelStatus === "human_verified" && c.schemaVersion === CARD_SCHEMA_VERSION)
  );
}

function keptCard(card: CardRow, costUsd: number | null): ExtractCardResult {
  const status = card.labelStatus as "rejected" | "human_verified";
  return { cardId: card.id, card: card.data as ExtractCardResult["card"], labelStatus: status, skipped: status, costUsd };
}

/** Keeps only factors whose quote is a verbatim slice of the decision; offsets come from code. */
function verifyFactors(text: string, factors: RawFactor[], warnings: string[]): CardFactor[] {
  const out: CardFactor[] = [];
  const seen = new Set<string>();
  for (const f of factors) {
    const q = locateQuote(text, f.quote);
    if (!q) {
      warnings.push(`factor "${f.factor}": quote not found in decision text, dropped`);
      continue;
    }
    const key = `${f.factor}:${q.start}:${q.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      factor: f.factor,
      ...(f.label ? { label: f.label } : {}),
      direction: f.direction,
      quote: q.quote,
      start_offset: q.start,
      end_offset: q.end,
    });
  }
  return out;
}

interface LabelResult {
  outcome: string | null;
  needsReview: boolean;
  costUsd: number | null;
  /** A lawyer's decision stands; the vote, if there was one, is discarded. */
  skipped?: boolean;
  setupProblem?: string;
}

/** Council vote on the outcome; disagreement -> review_queue. */
export async function labelOutcome(
  cardId: string,
  deps: ExtractDeps = {},
): Promise<{ outcome: string | null; needsReview: boolean; setupProblem?: string }> {
  const { outcome, needsReview, setupProblem } = await labelCard(cardId, deps);
  return { outcome, needsReview, ...(setupProblem ? { setupProblem } : {}) };
}

/**
 * Every council member votes independently (council.vote, identity = outcome code).
 * label_status = agreed only if ALL members answered, ALL chose the same code and the weakest
 * confidence is >= LOW_CONFIDENCE. Anything else (dissent, a failed member, no quorum, null outcome,
 * low confidence) -> disputed + review_queue. With a quorum the majority code is stored provisionally.
 * CouncilUnavailableError (a provider outage or a wrong setup) is not a vote: the card keeps its status, no review
 * item is created. A lawyer who decides the card while the council is voting wins: the vote is discarded.
 */
async function labelCard(cardId: string, deps: ExtractDeps): Promise<LabelResult> {
  const db = dbOf(deps);
  const registry = deps.registry ?? getRegistry();
  const [card] = await db.select().from(caseCards).where(eq(caseCards.id, cardId));
  if (!card) throw new Error(`labelOutcome: card ${cardId} not found`);
  // human_verified / rejected are end-states set by a lawyer: no council vote, no review queue, no status change
  if (card.labelStatus === "human_verified" || card.labelStatus === "rejected") {
    return { outcome: card.outcome, needsReview: false, costUsd: null, skipped: true };
  }
  const [dec] = await db.select().from(decisions).where(eq(decisions.id, card.decisionId));
  if (!dec) throw new Error(`labelOutcome: decision ${card.decisionId} not found`);
  const llm = deps.llm ?? (await getLlm());
  const domain = registry.domain(card.domain);

  const recompute = async () => {
    const [current] = await db.select({ group: decisions.caseGroupId }).from(decisions).where(eq(decisions.id, dec.id));
    await computeFinalOutcome(current?.group ?? card.caseGroupId ?? dec.id, deps);
  };

  const vote = await council.vote(
    llm,
    buildOutcomePrompt(domain, dec.text),
    outcomeVoteSchema(domain.outcomes.outcomes.map((o) => o.code)),
    {
      models: deps.labelerModels,
      system: OUTCOME_SYSTEM,
      key: (v) => String(v.outcome),
      purpose: "extract.outcome",
      jurisdiction: card.jurisdiction,
      domain: card.domain,
      temperature: 0,
    },
  ).catch(async (err: unknown) => {
    // the card may have been extracted anew: without a label it must not keep deciding the outcome of its dispute
    if (err instanceof CouncilUnavailableError) await recompute();
    throw err;
  });

  const outcome = vote.result?.outcome ?? null;
  const confidences = vote.votes.flatMap((v) => (v.ok && v.value ? [v.value.confidence] : []));
  const lowConfidence = confidences.length > 0 && Math.min(...confidences) < LOW_CONFIDENCE;
  const needsReview = vote.needsReview || outcome === null || lowConfidence;
  const votes: LabelerVote[] = vote.votes.map((v) => ({
    model: v.model,
    outcome: v.ok ? (v.value?.outcome ?? null) : null,
    ...(v.value ? { confidence: v.value.confidence } : {}),
    ...(v.error ? { error: v.error } : {}),
  }));

  // one transaction: the update locks the card, so a lawyer's decision comes either before both writes or after both
  const stored = await db.transaction(async (tx) => {
    const updated = await tx
      .update(caseCards)
      .set({
        outcome,
        labelStatus: needsReview ? "disputed" : "agreed",
        labelerVotes: votes,
        data: { ...card.data, outcome },
        updatedAt: new Date(),
      })
      .where(and(eq(caseCards.id, cardId), notInArray(caseCards.labelStatus, LAWYER_STATUSES)))
      .returning({ id: caseCards.id });
    if (updated.length === 0) return false;
    if (needsReview) {
      await enqueueReview(
        {
          cardId,
          reason: vote.needsReview || outcome === null ? "outcome_disagreement" : "outcome_low_confidence",
          payload: {
            councilId: vote.councilId,
            votes,
            agreement: vote.agreement,
            reachedQuorum: vote.reachedQuorum,
            provisionalOutcome: outcome,
          },
        },
        { ...deps, db: tx as unknown as ExtractDb },
      );
    }
    return true;
  });
  await recompute();
  const rest = { costUsd: vote.costUsd, ...(vote.setupProblem ? { setupProblem: vote.setupProblem } : {}) };
  if (!stored) {
    const [current] = await db.select({ outcome: caseCards.outcome }).from(caseCards).where(eq(caseCards.id, cardId));
    return { outcome: current?.outcome ?? null, needsReview: false, skipped: true, ...rest };
  }
  return { outcome, needsReview, ...rest };
}

/** Whether an outcome code ends the dispute, by the outcomes.yaml of the domain. */
export function finalityOf(registry: PluginRegistry): IsFinal {
  return (domain, code) => registry.domain(domain).outcomes.outcomes.find((o) => o.code === code)?.final !== false;
}

/**
 * Recomputes final_outcome and overturned for every card of a case group. Decisions of the group without a card take
 * part too: while the deciding act is not labelled, the outcome of the dispute is unknown.
 * Returns the final outcome (null if it is unknown or differs between the domains of the group).
 */
export async function computeFinalOutcome(caseGroupId: string, deps: ExtractDeps = {}): Promise<string | null> {
  const db = dbOf(deps);
  const rows = await db
    .select({
      id: decisions.id,
      domain: decisions.domain,
      instance: decisions.instance,
      decisionDate: decisions.decisionDate,
      copyOf: sql<string | null>`${decisions.metadata}->>'copyOf'`,
      cardId: caseCards.id,
      outcome: caseCards.outcome,
      labelStatus: caseCards.labelStatus,
      data: caseCards.data,
    })
    .from(decisions)
    .leftJoin(caseCards, eq(caseCards.decisionId, decisions.id))
    .where(
      or(
        eq(decisions.caseGroupId, caseGroupId),
        // decisions stored without a group: the card, or the decision itself, stands for it
        and(isNull(decisions.caseGroupId), or(eq(caseCards.caseGroupId, caseGroupId), eq(decisions.id, caseGroupId))),
      ),
    );

  const members = new Map<string, GroupDecision>();
  for (const { cardId, outcome, labelStatus, data, ...decision } of rows) {
    const member = members.get(decision.id) ?? { ...decision, cards: [] };
    members.set(decision.id, member);
    if (!cardId) continue;
    const overturned = data?.overturned;
    member.cards.push({
      id: cardId,
      outcome,
      labelStatus: labelStatus ?? "pending",
      extractedOverturned: typeof overturned === "boolean" ? overturned : null,
    });
  }
  const resolved = resolveGroup([...members.values()], finalityOf(deps.registry ?? getRegistry()));

  await db.transaction(async (tx) => {
    for (const [cardId, result] of resolved) {
      await tx.update(caseCards).set({ caseGroupId, ...result, updatedAt: new Date() }).where(eq(caseCards.id, cardId));
    }
  });
  const outcomes = new Set([...resolved.values()].map((r) => r.finalOutcome));
  return outcomes.size === 1 ? [...outcomes][0]! : null;
}

/** Adds a card to review_queue (idempotent: an open item with the same card and reason is reused). */
export async function enqueueReview(
  args: { cardId: string; reason: string; payload?: Record<string, unknown> },
  deps: ExtractDeps = {},
): Promise<string> {
  const db = dbOf(deps);
  const [open] = await db
    .select({ id: reviewQueue.id })
    .from(reviewQueue)
    .where(and(eq(reviewQueue.cardId, args.cardId), eq(reviewQueue.reason, args.reason), eq(reviewQueue.status, "open")));
  if (open) return open.id;
  const [card] = await db
    .select({ jurisdiction: caseCards.jurisdiction, domain: caseCards.domain })
    .from(caseCards)
    .where(eq(caseCards.id, args.cardId));
  if (!card) throw new Error(`enqueueReview: card ${args.cardId} not found`);
  const [row] = await db
    .insert(reviewQueue)
    .values({ ...card, cardId: args.cardId, reason: args.reason, payload: args.payload ?? {} })
    .returning({ id: reviewQueue.id });
  return row!.id;
}
