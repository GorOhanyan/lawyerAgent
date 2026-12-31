/**
 * Drizzle schema: single source of truth for the database.
 * Change it, then run `pnpm db:generate` to create a migration in drizzle/.
 *
 * Rules:
 * - Every jurisdiction/domain-scoped table has `jurisdiction` (+ `domain` where meaningful).
 *   Search and statistics must always filter by them.
 * - Offsets (`start_offset`/`end_offset`) are character offsets into `decisions.text`.
 * - `tsv` columns are generated from `fts_config` (taken from the jurisdiction manifest).
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { EMBEDDING_DIM, regconfig, tsvector } from "./columns";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
const jurisdiction = () =>
  text("jurisdiction")
    .notNull()
    .references(() => jurisdictions.code);
const domain = () =>
  text("domain")
    .notNull()
    .references(() => domains.slug);

// ---------------------------------------------------------------------------
// Enums (domain-independent; domain-specific values live in plugin yaml files)
// ---------------------------------------------------------------------------

export const sourceKind = pgEnum("source_kind", ["legislation", "practice"]);

/** Generic instance level; the jurisdiction manifest maps its courts onto these. */
export const instanceLevel = pgEnum("instance_level", [
  "first",
  "appeal",
  "cassation",
  "supervisory",
  "supreme",
  "other",
]);

export const labelStatus = pgEnum("label_status", [
  "pending", // not labeled yet
  "agreed", // council reached quorum
  "disputed", // council disagreed -> review_queue
  "human_verified", // reviewed by a lawyer
  "rejected", // card is invalid / not a decision on the merits
]);

export const reviewStatus = pgEnum("review_status", ["open", "in_progress", "resolved", "dismissed"]);

export const reportStatus = pgEnum("report_status", ["draft", "verified", "flagged", "failed"]);

export const goldenStatus = pgEnum("golden_status", ["draft", "lawyer_reviewed"]);

export const llmCallStatus = pgEnum("llm_call_status", ["ok", "error"]);

// ---------------------------------------------------------------------------
// Plugin registries (synced from src/jurisdictions and src/domains on startup)
// ---------------------------------------------------------------------------

export const jurisdictions = pgTable("jurisdictions", {
  code: text("code").primaryKey(), // e.g. "ru"
  name: text("name").notNull(),
  language: text("language").notNull(), // BCP 47, e.g. "ru"
  ftsConfig: regconfig("fts_config").notNull(), // e.g. 'russian'
  manifest: jsonb("manifest").notNull().$type<Record<string, unknown>>(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const domains = pgTable("domains", {
  slug: text("slug").primaryKey(), // "<area>/<slug>", e.g. "civil/land"
  area: text("area").notNull(), // e.g. "civil"
  name: text("name").notNull(),
  taxonomy: jsonb("taxonomy").notNull().$type<unknown>(),
  outcomes: jsonb("outcomes").notNull().$type<unknown>(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sources = pgTable(
  "sources",
  {
    id: id(),
    jurisdiction: jurisdiction(),
    kind: sourceKind("kind").notNull(),
    code: text("code").notNull(), // adapter id, e.g. "consultant", "sudact"
    name: text("name").notNull(),
    url: text("url"),
    config: jsonb("config").notNull().default({}).$type<Record<string, unknown>>(),
    tosChecked: boolean("tos_checked").notNull().default(false),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("sources_jur_kind_code_uq").on(t.jurisdiction, t.kind, t.code)],
);

// ---------------------------------------------------------------------------
// Legislation
// ---------------------------------------------------------------------------

export const acts = pgTable(
  "acts",
  {
    id: id(),
    jurisdiction: jurisdiction(),
    /** null = cross-domain act (e.g. a civil code used by every civil domain). */
    domain: text("domain").references(() => domains.slug),
    sourceId: uuid("source_id").references(() => sources.id),
    externalId: text("external_id").notNull(), // id in the source system
    kind: text("kind").notNull(), // code | law | plenum | review | ... (jurisdiction-defined)
    title: text("title").notNull(),
    shortTitle: text("short_title"), // e.g. "ГК РФ"
    number: text("number"), // e.g. "218-ФЗ"
    adoptedAt: date("adopted_at"),
    url: text("url"),
    metadata: jsonb("metadata").notNull().default({}).$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("acts_jur_external_uq").on(t.jurisdiction, t.externalId),
    index("acts_jur_domain_idx").on(t.jurisdiction, t.domain),
  ],
);

/** One row per revision of an article/paragraph. Pick by decision date: valid_from <= d < valid_to. */
export const provisions = pgTable(
  "provisions",
  {
    id: id(),
    actId: uuid("act_id")
      .notNull()
      .references(() => acts.id, { onDelete: "cascade" }),
    jurisdiction: jurisdiction(),
    /** Normalized hierarchical path, e.g. "art:26/part:1/item:32". */
    path: text("path").notNull(),
    /** Human-readable reference, e.g. "п. 32 ч. 1 ст. 26". */
    label: text("label").notNull(),
    heading: text("heading"),
    text: text("text").notNull(),
    validFrom: date("valid_from").notNull(),
    validTo: date("valid_to"), // null = currently in force
    revisionRef: text("revision_ref"), // source revision id / amending act
    contentHash: text("content_hash").notNull(),
    ftsConfig: regconfig("fts_config").notNull(),
    tsv: tsvector("tsv").generatedAlwaysAs(
      sql`to_tsvector(fts_config, coalesce(heading, '') || ' ' || text)`,
    ),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIM }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("provisions_act_path_from_uq").on(t.actId, t.path, t.validFrom),
    index("provisions_jur_idx").on(t.jurisdiction),
    index("provisions_tsv_idx").using("gin", t.tsv),
    index("provisions_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
    check("provisions_valid_range_ck", sql`${t.validTo} is null or ${t.validTo} > ${t.validFrom}`),
  ],
);

// ---------------------------------------------------------------------------
// Practice
// ---------------------------------------------------------------------------

export const decisions = pgTable(
  "decisions",
  {
    id: id(),
    jurisdiction: jurisdiction(),
    domain: domain(),
    sourceId: uuid("source_id").references(() => sources.id),
    externalId: text("external_id"), // id in the source system
    court: text("court").notNull(),
    courtCode: text("court_code"), // court type code from the jurisdiction manifest
    instance: instanceLevel("instance").notNull(),
    docType: text("doc_type"), // решение / определение / постановление ...
    decisionDate: date("decision_date").notNull(),
    caseNumber: text("case_number").notNull(), // as printed
    caseNumberNormalized: text("case_number_normalized"), // via manifest.caseNumber.normalize
    region: text("region"),
    url: text("url"),
    text: text("text").notNull(),
    /**
     * All instances of one dispute share a case_group_id ("one case - one vote").
     * Filled by the instance linker; defaults to the decision's own id.
     */
    caseGroupId: uuid("case_group_id"),
    /** sha256 of normalized text; dedup across sources. */
    contentHash: text("content_hash").notNull(),
    metadata: jsonb("metadata").notNull().default({}).$type<Record<string, unknown>>(),
    ftsConfig: regconfig("fts_config").notNull(),
    tsv: tsvector("tsv").generatedAlwaysAs(sql`to_tsvector(fts_config, text)`),
    ingestedAt: createdAt(),
  },
  (t) => [
    uniqueIndex("decisions_jur_hash_uq").on(t.jurisdiction, t.contentHash),
    index("decisions_jur_domain_date_idx").on(t.jurisdiction, t.domain, t.decisionDate),
    index("decisions_case_group_idx").on(t.caseGroupId),
    index("decisions_case_number_idx").on(t.jurisdiction, t.caseNumberNormalized),
    index("decisions_tsv_idx").using("gin", t.tsv),
  ],
);

export const chunks = pgTable(
  "chunks",
  {
    id: id(),
    decisionId: uuid("decision_id")
      .notNull()
      .references(() => decisions.id, { onDelete: "cascade" }),
    jurisdiction: jurisdiction(),
    domain: domain(),
    ord: integer("ord").notNull(),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    text: text("text").notNull(),
    ftsConfig: regconfig("fts_config").notNull(),
    tsv: tsvector("tsv").generatedAlwaysAs(sql`to_tsvector(fts_config, text)`),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIM }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("chunks_decision_ord_uq").on(t.decisionId, t.ord),
    index("chunks_jur_domain_idx").on(t.jurisdiction, t.domain),
    index("chunks_tsv_idx").using("gin", t.tsv),
    index("chunks_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);

// ---------------------------------------------------------------------------
// Case cards (structured extraction)
// ---------------------------------------------------------------------------

/** One labeler's vote on the outcome (see src/core/llm/council.ts). */
export type LabelerVote = {
  model: string;
  outcome: string | null;
  confidence?: number;
  error?: string;
};

export const caseCards = pgTable(
  "case_cards",
  {
    id: id(),
    decisionId: uuid("decision_id")
      .notNull()
      .references(() => decisions.id, { onDelete: "cascade" }),
    caseGroupId: uuid("case_group_id"),
    jurisdiction: jurisdiction(),
    domain: domain(),
    /** Full card: BaseCaseCard + domain extension (validated by the domain zod schema). */
    data: jsonb("data").notNull().$type<Record<string, unknown>>(),
    /** Outcome of this decision (code from the domain outcomes.yaml). */
    outcome: text("outcome"),
    /** Final outcome of the whole case group (after appeal/cassation). Used for statistics. */
    finalOutcome: text("final_outcome"),
    /** Whether this decision was later overturned by a higher instance. */
    overturned: boolean("overturned"),
    topics: text("topics").array().notNull().default(sql`'{}'::text[]`),
    labelStatus: labelStatus("label_status").notNull().default("pending"),
    labelerVotes: jsonb("labeler_votes").notNull().default([]).$type<LabelerVote[]>(),
    schemaVersion: integer("schema_version").notNull().default(1),
    extractorModel: text("extractor_model"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("case_cards_decision_version_uq").on(t.decisionId, t.schemaVersion),
    index("case_cards_jur_domain_idx").on(t.jurisdiction, t.domain),
    index("case_cards_group_idx").on(t.caseGroupId),
    index("case_cards_topics_idx").using("gin", t.topics),
    index("case_cards_label_status_idx").on(t.labelStatus),
  ],
);

export const cardFactors = pgTable(
  "card_factors",
  {
    id: id(),
    cardId: uuid("card_id")
      .notNull()
      .references(() => caseCards.id, { onDelete: "cascade" }),
    jurisdiction: jurisdiction(),
    domain: domain(),
    /** Factor code from the domain taxonomy (or free-form label if not in taxonomy). */
    factor: text("factor").notNull(),
    label: text("label"),
    /** How the factor pushed the court: for the claimant, against, or neutral. */
    direction: text("direction"),
    /** Verbatim quote from decisions.text. */
    quote: text("quote").notNull(),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    /** Set by verify: quote === decisions.text.slice(start, end). */
    quoteVerified: boolean("quote_verified").notNull().default(false),
  },
  (t) => [
    index("card_factors_card_idx").on(t.cardId),
    index("card_factors_factor_idx").on(t.jurisdiction, t.domain, t.factor),
  ],
);

export const cardProvisions = pgTable(
  "card_provisions",
  {
    id: id(),
    cardId: uuid("card_id")
      .notNull()
      .references(() => caseCards.id, { onDelete: "cascade" }),
    jurisdiction: jurisdiction(),
    /** Resolved provision revision in force at the decision date (null if not resolved yet). */
    provisionId: uuid("provision_id").references(() => provisions.id),
    /** Reference as written in the decision, e.g. "п. 32 ч. 1 ст. 26 Закона № 218-ФЗ". */
    rawRef: text("raw_ref").notNull(),
    quote: text("quote"),
    startOffset: integer("start_offset"),
    endOffset: integer("end_offset"),
    /** True if the provision changed after the decision date. */
    changedSince: boolean("changed_since"),
  },
  (t) => [
    index("card_provisions_card_idx").on(t.cardId),
    index("card_provisions_provision_idx").on(t.provisionId),
  ],
);

export const reviewQueue = pgTable(
  "review_queue",
  {
    id: id(),
    jurisdiction: jurisdiction(),
    domain: domain(),
    cardId: uuid("card_id").references(() => caseCards.id, { onDelete: "cascade" }),
    goldenItemId: uuid("golden_item_id").references(() => goldenItems.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(), // outcome_disagreement | quote_mismatch | golden_disagreement | ...
    status: reviewStatus("status").notNull().default("open"),
    payload: jsonb("payload").notNull().default({}).$type<Record<string, unknown>>(),
    resolution: jsonb("resolution").$type<Record<string, unknown>>(),
    assignee: text("assignee"),
    createdAt: createdAt(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [index("review_queue_status_idx").on(t.jurisdiction, t.domain, t.status)],
);

// ---------------------------------------------------------------------------
// Queries and reports
// ---------------------------------------------------------------------------

export const queries = pgTable(
  "queries",
  {
    id: id(),
    jurisdiction: jurisdiction(),
    domain: domain(),
    text: text("text").notNull(),
    /** Output of analytics.parseQuery (period, features, ...). */
    parsed: jsonb("parsed").$type<Record<string, unknown>>(),
    filters: jsonb("filters").notNull().default({}).$type<Record<string, unknown>>(),
    channel: text("channel").notNull().default("web"), // web | api | mcp | eval
    createdAt: createdAt(),
  },
  (t) => [index("queries_jur_domain_idx").on(t.jurisdiction, t.domain, t.createdAt)],
);

export const reports = pgTable(
  "reports",
  {
    id: id(),
    queryId: uuid("query_id")
      .notNull()
      .references(() => queries.id, { onDelete: "cascade" }),
    jurisdiction: jurisdiction(),
    domain: domain(),
    /** `Report` from src/core/types.ts. */
    report: jsonb("report").notNull().$type<Record<string, unknown>>(),
    /** Rendered markdown text of the report (synthesis output). */
    text: text("text"),
    /** Quote checks + critic findings (src/core/verify). */
    verification: jsonb("verification").$type<Record<string, unknown>>(),
    status: reportStatus("status").notNull().default("draft"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    createdAt: createdAt(),
  },
  (t) => [index("reports_query_idx").on(t.queryId)],
);

// ---------------------------------------------------------------------------
// Eval
// ---------------------------------------------------------------------------

export const goldenItems = pgTable(
  "golden_items",
  {
    id: id(),
    jurisdiction: jurisdiction(),
    domain: domain(),
    question: text("question").notNull(),
    /** Expected provisions, plenum positions, scenarios, factors (eval/ schema). */
    expected: jsonb("expected").notNull().$type<Record<string, unknown>>(),
    /** Reference shares computed after corpus collection. */
    expectedShares: jsonb("expected_shares").$type<Record<string, unknown>>(),
    status: goldenStatus("status").notNull().default("draft"),
    reviewer: text("reviewer"),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("golden_items_jur_domain_idx").on(t.jurisdiction, t.domain, t.status)],
);

// ---------------------------------------------------------------------------
// LLM accounting
// ---------------------------------------------------------------------------

/** One row per LLM/decision API attempt (written by src/core/llm logger). */
export const llmCalls = pgTable(
  "llm_calls",
  {
    id: id(),
    role: text("role").notNull(), // synth | extract | council | critic | decision
    purpose: text("purpose"), // free-form tag, e.g. "extract.card", "council.vote:outcome"
    provider: text("provider").notNull(), // openrouter | decisions | ...
    model: text("model").notNull(),
    /** Groups the parallel calls of one council primitive. */
    councilId: uuid("council_id"),
    attempt: integer("attempt").notNull().default(1),
    status: llmCallStatus("status").notNull(),
    error: text("error"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    latencyMs: integer("latency_ms"),
    requestId: text("request_id"),
    jurisdiction: text("jurisdiction"),
    domain: text("domain"),
    queryId: uuid("query_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("llm_calls_created_idx").on(t.createdAt),
    index("llm_calls_council_idx").on(t.councilId),
    index("llm_calls_query_idx").on(t.queryId),
  ],
);

/** Row type re-exports. */
export type Decision = typeof decisions.$inferSelect;
export type NewDecision = typeof decisions.$inferInsert;
export type CaseCardRow = typeof caseCards.$inferSelect;
export type NewCaseCardRow = typeof caseCards.$inferInsert;
export type Provision = typeof provisions.$inferSelect;
export type Act = typeof acts.$inferSelect;
export type LlmCallRow = typeof llmCalls.$inferInsert;
