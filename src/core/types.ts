/**
 * Shared contracts of lawyerAI. Every module speaks these types.
 *
 * Invariants (enforced by code, never by an LLM):
 * - Every share / ci_* / n in a Report is computed by src/core/analytics from case_cards.
 * - One case group = one vote, counted by its FINAL outcome.
 * - Every quote is verbatim: decisions.text.slice(offset, offset + quote.length) === quote.
 * - Every claim has at least one source (case_id or provision_id).
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Primitive ids
// ---------------------------------------------------------------------------

/** Jurisdiction code, e.g. "ru". */
export const JurisdictionCode = z.string().regex(/^[a-z]{2,8}$/);
export type JurisdictionCode = z.infer<typeof JurisdictionCode>;

/** Domain slug "<area>/<slug>", e.g. "civil/land". */
export const DomainSlug = z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/);
export type DomainSlug = z.infer<typeof DomainSlug>;

/** Generic instance level (see instance_level enum in the DB schema). */
export const InstanceLevel = z.enum(["first", "appeal", "cassation", "supervisory", "supreme", "other"]);
export type InstanceLevel = z.infer<typeof InstanceLevel>;

/** Inclusive ISO date range. */
export const Period = z.object({
  from: z.string().date().nullable(),
  to: z.string().date().nullable(),
});
export type Period = z.infer<typeof Period>;

// ---------------------------------------------------------------------------
// Sources of claims
// ---------------------------------------------------------------------------

export const SourceRef = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("case"),
    /** decisions.id (or case_cards.decision_id). */
    case_id: z.string().uuid(),
    quote: z.string().optional(),
    offset: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("provision"),
    /** provisions.id (revision in force at the relevant date). */
    provision_id: z.string().uuid(),
    quote: z.string().optional(),
  }),
  z.object({
    /** Statistics computed by code, e.g. "scenario[0].outcomes[1].share". */
    kind: z.literal("stat"),
    path: z.string(),
  }),
]);
export type SourceRef = z.infer<typeof SourceRef>;

// ---------------------------------------------------------------------------
// Report (the "аналитическая справка")
// ---------------------------------------------------------------------------

export const OutcomeShare = z.object({
  /** Outcome code from the domain outcomes.yaml. */
  label: z.string(),
  /** n_outcome / n_scenario, 0..1. */
  share: z.number().min(0).max(1),
  /** Wilson 95% interval. */
  ci_low: z.number().min(0).max(1),
  ci_high: z.number().min(0).max(1),
  n: z.number().int().nonnegative(),
});
export type OutcomeShare = z.infer<typeof OutcomeShare>;

export const FactorStat = z.object({
  /** Factor code from the domain taxonomy. */
  factor: z.string(),
  label: z.string(),
  /** Number of cases in the scenario where the court relied on the factor. */
  n: z.number().int().nonnegative(),
  /** n / scenario.n */
  share: z.number().min(0).max(1),
  /** Outcome distribution among cases with the factor. */
  outcomes: z.array(OutcomeShare),
});
export type FactorStat = z.infer<typeof FactorStat>;

export const CaseExample = z.object({
  case_id: z.string().uuid(),
  /** Verbatim quote from decisions.text. */
  quote: z.string().min(1),
  /** Character offset of the quote in decisions.text. */
  offset: z.number().int().nonnegative(),
  court: z.string().optional(),
  case_number: z.string().optional(),
  decision_date: z.string().optional(),
  url: z.string().url().optional(),
  outcome: z.string().optional(),
});
export type CaseExample = z.infer<typeof CaseExample>;

export const Scenario = z.object({
  title: z.string(),
  description: z.string().optional(),
  /** Number of case groups (one case = one vote). */
  n: z.number().int().nonnegative(),
  outcomes: z.array(OutcomeShare),
  factors: z.array(FactorStat),
  examples: z.array(CaseExample),
  /** n === 1: shown as a separate "rare position" row, never merged into "other". */
  rare: z.boolean().optional(),
  /** n < LOW_DATA_THRESHOLD. */
  low_data: z.boolean().optional(),
});
export type Scenario = z.infer<typeof Scenario>;

export const UncoveredScenario = z.object({
  title: z.string(),
  /** Why the scenario is expected (norm, plenum ruling, review), with sources. */
  basis: z.string().optional(),
  sources: z.array(SourceRef).default([]),
});
export type UncoveredScenario = z.infer<typeof UncoveredScenario>;

export const Limitations = z.object({
  /** Candidate decisions checked by the relevance filter. */
  checked: z.number().int().nonnegative(),
  /** Relevant case groups used in statistics. */
  relevant: z.number().int().nonnegative(),
  period: Period,
  regions: z.array(z.string()),
  instances: z.array(InstanceLevel),
  /** Sources that are not in the database (e.g. "kad.arbitr.ru"). */
  missing_sources: z.array(z.string()),
  /** Scenario titles with n < LOW_DATA_THRESHOLD. */
  low_data: z.array(z.string()),
  /** Free-form notes, e.g. "по базе установить нельзя". */
  notes: z.array(z.string()).default([]),
});
export type Limitations = z.infer<typeof Limitations>;

export const Claim = z.object({
  text: z.string(),
  sources: z.array(SourceRef).min(1),
});
export type Claim = z.infer<typeof Claim>;

export const OPINION_DISCLAIMER = "мнение модели, не подтверждено статистикой базы" as const;

export const Opinion = z.object({
  text: z.string().trim().min(1),
  model: z.string().trim().min(1),
  provisions: z.array(SourceRef),
  disclaimer: z.literal(OPINION_DISCLAIMER),
});
export type Opinion = z.infer<typeof Opinion>;

export const Report = z.object({
  query: z.string(),
  jurisdiction: JurisdictionCode,
  domain: DomainSlug,
  scenarios: z.array(Scenario),
  uncovered_scenarios: z.array(UncoveredScenario),
  limitations: Limitations,
  claims: z.array(Claim),
  opinion: Opinion.optional(),
  generated_at: z.string().datetime().optional(),
});
export type Report = z.infer<typeof Report>;

/** Scenarios with fewer case groups than this get a "мало данных" warning. */
export const LOW_DATA_THRESHOLD = 5;

// ---------------------------------------------------------------------------
// Case card (base part; domains extend it via DomainPlugin.cardSchema)
// ---------------------------------------------------------------------------

export const CardFactor = z.object({
  factor: z.string(),
  label: z.string().optional(),
  direction: z.enum(["pro", "contra", "neutral"]).optional(),
  quote: z.string().min(1),
  start_offset: z.number().int().nonnegative(),
  end_offset: z.number().int().nonnegative(),
});
export type CardFactor = z.infer<typeof CardFactor>;

export const CardProvisionRef = z.object({
  raw_ref: z.string(),
  provision_id: z.string().uuid().nullable().optional(),
  quote: z.string().optional(),
  start_offset: z.number().int().nonnegative().optional(),
  end_offset: z.number().int().nonnegative().optional(),
});
export type CardProvisionRef = z.infer<typeof CardProvisionRef>;

export const BaseCaseCard = z.object({
  topics: z.array(z.string()),
  /** 2-3 sentences. */
  summary: z.string(),
  claims: z.array(z.string()),
  /** Outcome code from the domain outcomes.yaml. */
  outcome: z.string(),
  factors: z.array(CardFactor),
  provisions: z.array(CardProvisionRef),
  /** Was this decision overturned by a higher instance (if known from the text)? */
  overturned: z.boolean().nullable(),
});
export type BaseCaseCard = z.infer<typeof BaseCaseCard>;

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

export const QueryFilters = z.object({
  jurisdiction: JurisdictionCode,
  domain: DomainSlug,
  period: Period.optional(),
  instances: z.array(InstanceLevel).optional(),
  regions: z.array(z.string()).optional(),
});
export type QueryFilters = z.infer<typeof QueryFilters>;

export const ParsedQuery = z.object({
  text: z.string(),
  filters: QueryFilters,
  /** Key scenario features, e.g. "увеличение площади > 10%". */
  features: z.array(z.string()),
  /** Taxonomy topic codes. */
  topics: z.array(z.string()),
  /** Provision references mentioned in or implied by the query. */
  provisions: z.array(z.string()),
});
export type ParsedQuery = z.infer<typeof ParsedQuery>;
