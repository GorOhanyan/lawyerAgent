CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TYPE "public"."golden_status" AS ENUM('draft', 'lawyer_reviewed');--> statement-breakpoint
CREATE TYPE "public"."instance_level" AS ENUM('first', 'appeal', 'cassation', 'supervisory', 'supreme', 'other');--> statement-breakpoint
CREATE TYPE "public"."label_status" AS ENUM('pending', 'agreed', 'disputed', 'human_verified', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."llm_call_status" AS ENUM('ok', 'error');--> statement-breakpoint
CREATE TYPE "public"."report_status" AS ENUM('draft', 'verified', 'flagged', 'failed');--> statement-breakpoint
CREATE TYPE "public"."review_status" AS ENUM('open', 'in_progress', 'resolved', 'dismissed');--> statement-breakpoint
CREATE TYPE "public"."source_kind" AS ENUM('legislation', 'practice');--> statement-breakpoint
CREATE TABLE "acts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text,
	"source_id" uuid,
	"external_id" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"short_title" text,
	"number" text,
	"adopted_at" date,
	"url" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_factors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"factor" text NOT NULL,
	"label" text,
	"direction" text,
	"quote" text NOT NULL,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"quote_verified" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_provisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"provision_id" uuid,
	"raw_ref" text NOT NULL,
	"quote" text,
	"start_offset" integer,
	"end_offset" integer,
	"changed_since" boolean
);
--> statement-breakpoint
CREATE TABLE "case_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"decision_id" uuid NOT NULL,
	"case_group_id" uuid,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"data" jsonb NOT NULL,
	"outcome" text,
	"final_outcome" text,
	"overturned" boolean,
	"topics" text[] DEFAULT '{}'::text[] NOT NULL,
	"label_status" "label_status" DEFAULT 'pending' NOT NULL,
	"labeler_votes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"extractor_model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"decision_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"ord" integer NOT NULL,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"text" text NOT NULL,
	"fts_config" "regconfig" NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector(fts_config, text)) STORED,
	"embedding" vector(1024),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"source_id" uuid,
	"external_id" text,
	"court" text NOT NULL,
	"court_code" text,
	"instance" "instance_level" NOT NULL,
	"doc_type" text,
	"decision_date" date NOT NULL,
	"case_number" text NOT NULL,
	"case_number_normalized" text,
	"region" text,
	"url" text,
	"text" text NOT NULL,
	"case_group_id" uuid,
	"content_hash" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fts_config" "regconfig" NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector(fts_config, text)) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "domains" (
	"slug" text PRIMARY KEY NOT NULL,
	"area" text NOT NULL,
	"name" text NOT NULL,
	"taxonomy" jsonb NOT NULL,
	"outcomes" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "golden_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"question" text NOT NULL,
	"expected" jsonb NOT NULL,
	"expected_shares" jsonb,
	"status" "golden_status" DEFAULT 'draft' NOT NULL,
	"reviewer" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jurisdictions" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"language" text NOT NULL,
	"fts_config" "regconfig" NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"role" text NOT NULL,
	"purpose" text,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"council_id" uuid,
	"attempt" integer DEFAULT 1 NOT NULL,
	"status" "llm_call_status" NOT NULL,
	"error" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_usd" numeric(12, 6),
	"latency_ms" integer,
	"request_id" text,
	"jurisdiction" text,
	"domain" text,
	"query_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"act_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"path" text NOT NULL,
	"label" text NOT NULL,
	"heading" text,
	"text" text NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"revision_ref" text,
	"content_hash" text NOT NULL,
	"fts_config" "regconfig" NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector(fts_config, coalesce(heading, '') || ' ' || text)) STORED,
	"embedding" vector(1024),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provisions_valid_range_ck" CHECK ("provisions"."valid_to" is null or "provisions"."valid_to" > "provisions"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "queries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"text" text NOT NULL,
	"parsed" jsonb,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"channel" text DEFAULT 'web' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"query_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"report" jsonb NOT NULL,
	"text" text,
	"verification" jsonb,
	"status" "report_status" DEFAULT 'draft' NOT NULL,
	"cost_usd" numeric(12, 6),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_queue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurisdiction" text NOT NULL,
	"domain" text NOT NULL,
	"card_id" uuid,
	"golden_item_id" uuid,
	"reason" text NOT NULL,
	"status" "review_status" DEFAULT 'open' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resolution" jsonb,
	"assignee" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurisdiction" text NOT NULL,
	"kind" "source_kind" NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"url" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tos_checked" boolean DEFAULT false NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "acts" ADD CONSTRAINT "acts_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acts" ADD CONSTRAINT "acts_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acts" ADD CONSTRAINT "acts_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_factors" ADD CONSTRAINT "card_factors_card_id_case_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."case_cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_factors" ADD CONSTRAINT "card_factors_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_factors" ADD CONSTRAINT "card_factors_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_provisions" ADD CONSTRAINT "card_provisions_card_id_case_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."case_cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_provisions" ADD CONSTRAINT "card_provisions_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_provisions" ADD CONSTRAINT "card_provisions_provision_id_provisions_id_fk" FOREIGN KEY ("provision_id") REFERENCES "public"."provisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_cards" ADD CONSTRAINT "case_cards_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_cards" ADD CONSTRAINT "case_cards_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_cards" ADD CONSTRAINT "case_cards_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_decision_id_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."decisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "golden_items" ADD CONSTRAINT "golden_items_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "golden_items" ADD CONSTRAINT "golden_items_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provisions" ADD CONSTRAINT "provisions_act_id_acts_id_fk" FOREIGN KEY ("act_id") REFERENCES "public"."acts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provisions" ADD CONSTRAINT "provisions_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queries" ADD CONSTRAINT "queries_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queries" ADD CONSTRAINT "queries_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_query_id_queries_id_fk" FOREIGN KEY ("query_id") REFERENCES "public"."queries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_queue" ADD CONSTRAINT "review_queue_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_queue" ADD CONSTRAINT "review_queue_domain_domains_slug_fk" FOREIGN KEY ("domain") REFERENCES "public"."domains"("slug") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_queue" ADD CONSTRAINT "review_queue_card_id_case_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."case_cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_queue" ADD CONSTRAINT "review_queue_golden_item_id_golden_items_id_fk" FOREIGN KEY ("golden_item_id") REFERENCES "public"."golden_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_jurisdiction_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "acts_jur_external_uq" ON "acts" USING btree ("jurisdiction","external_id");--> statement-breakpoint
CREATE INDEX "acts_jur_domain_idx" ON "acts" USING btree ("jurisdiction","domain");--> statement-breakpoint
CREATE INDEX "card_factors_card_idx" ON "card_factors" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "card_factors_factor_idx" ON "card_factors" USING btree ("jurisdiction","domain","factor");--> statement-breakpoint
CREATE INDEX "card_provisions_card_idx" ON "card_provisions" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "card_provisions_provision_idx" ON "card_provisions" USING btree ("provision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "case_cards_decision_version_uq" ON "case_cards" USING btree ("decision_id","schema_version");--> statement-breakpoint
CREATE INDEX "case_cards_jur_domain_idx" ON "case_cards" USING btree ("jurisdiction","domain");--> statement-breakpoint
CREATE INDEX "case_cards_group_idx" ON "case_cards" USING btree ("case_group_id");--> statement-breakpoint
CREATE INDEX "case_cards_topics_idx" ON "case_cards" USING gin ("topics");--> statement-breakpoint
CREATE INDEX "case_cards_label_status_idx" ON "case_cards" USING btree ("label_status");--> statement-breakpoint
CREATE UNIQUE INDEX "chunks_decision_ord_uq" ON "chunks" USING btree ("decision_id","ord");--> statement-breakpoint
CREATE INDEX "chunks_jur_domain_idx" ON "chunks" USING btree ("jurisdiction","domain");--> statement-breakpoint
CREATE INDEX "chunks_tsv_idx" ON "chunks" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "chunks_embedding_idx" ON "chunks" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "decisions_jur_hash_uq" ON "decisions" USING btree ("jurisdiction","content_hash");--> statement-breakpoint
CREATE INDEX "decisions_jur_domain_date_idx" ON "decisions" USING btree ("jurisdiction","domain","decision_date");--> statement-breakpoint
CREATE INDEX "decisions_case_group_idx" ON "decisions" USING btree ("case_group_id");--> statement-breakpoint
CREATE INDEX "decisions_case_number_idx" ON "decisions" USING btree ("jurisdiction","case_number_normalized");--> statement-breakpoint
CREATE INDEX "decisions_tsv_idx" ON "decisions" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "golden_items_jur_domain_idx" ON "golden_items" USING btree ("jurisdiction","domain","status");--> statement-breakpoint
CREATE INDEX "llm_calls_created_idx" ON "llm_calls" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "llm_calls_council_idx" ON "llm_calls" USING btree ("council_id");--> statement-breakpoint
CREATE INDEX "llm_calls_query_idx" ON "llm_calls" USING btree ("query_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provisions_act_path_from_uq" ON "provisions" USING btree ("act_id","path","valid_from");--> statement-breakpoint
CREATE INDEX "provisions_jur_idx" ON "provisions" USING btree ("jurisdiction");--> statement-breakpoint
CREATE INDEX "provisions_tsv_idx" ON "provisions" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "provisions_embedding_idx" ON "provisions" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "queries_jur_domain_idx" ON "queries" USING btree ("jurisdiction","domain","created_at");--> statement-breakpoint
CREATE INDEX "reports_query_idx" ON "reports" USING btree ("query_id");--> statement-breakpoint
CREATE INDEX "review_queue_status_idx" ON "review_queue" USING btree ("jurisdiction","domain","status");--> statement-breakpoint
CREATE UNIQUE INDEX "sources_jur_kind_code_uq" ON "sources" USING btree ("jurisdiction","kind","code");