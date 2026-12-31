/**
 * Plugin registry: the only place where the core learns about concrete
 * jurisdictions (src/jurisdictions/<code>) and domains (src/domains/<area>/<slug>).
 *
 * Plugins are discovered by `pnpm plugins:gen` (scripts/gen-plugins.ts), which writes
 * src/plugins/generated.ts with static imports (bundler-safe) and inlines the YAML files.
 * It runs automatically before dev/build/typecheck/test.
 */
import { z } from "zod";
import type { InstanceLevel } from "@/core/types";
import { generatedDomains, generatedJurisdictions } from "./generated";

// ===========================================================================
// Jurisdiction plugins
// ===========================================================================

export interface CourtLevel {
  /** Stable code, e.g. "district", "magistrate", "appeal_regional", "kassation_general", "supreme". */
  code: string;
  name: string;
  /** Generic level used by the core for filters and weighting. */
  instance: InstanceLevel;
  /** Higher = more authoritative (used to weight decisions and pick the final outcome). */
  rank: number;
  /** Regexes / substrings that identify the court by name in a document. */
  namePatterns?: string[];
}

export interface CaseNumberFormat {
  /** Regex sources (no flags) that match case numbers, e.g. "\\d{1,2}-\\d+/\\d{4}". */
  patterns: string[];
  /** Canonical form used for dedup and instance linking. */
  normalize(raw: string): string;
  /**
   * Full number of a decision whose stored number may have lost its beginning, looked up in the sources (title, first
   * lines of the text). Returns the stored number if nothing longer is printed there.
   */
  recover?(stored: string, ...sources: (string | undefined)[]): string;
  /** True if no two courts of the country can issue this (normalized) number. Default: every court numbers its own cases. */
  uniqueAcrossCourts?(normalized: string): boolean;
  example?: string;
}

export type ProceedingType = "civil" | "criminal" | "administrative" | "other";

export interface ProceedingsClassifier {
  /** Judge the kind of proceeding; `caseNumber` is the recovered full number (the stored one may be a truncated suffix). */
  classify(input: { caseNumber: string; title?: string; textHead?: string; category?: string }): {
    type: ProceedingType;
    caseNumber: string;
  };
  /** Proceeding types a domain may contain, e.g. "civil/*" => ["civil"]; null = no restriction. */
  allowed(domain: string): string[] | null;
}

/** The act named in a written reference. */
export interface ActRef {
  /** What to look the act up by: its official number, short title or title. */
  name: string;
  /**
   * True if `name` is an official number or the name of a code: an act with another number and short title is then
   * certainly a different act. False for a title in free wording.
   */
  exact: boolean;
  /** Year of adoption, if the reference prints it: numbers are repeated every year. */
  year?: number;
}

/** A written reference to a norm ("п. 32 ч. 1 ст. 26 Закона № 218-ФЗ") split into its components. */
export interface ParsedProvisionRef {
  /** null: no act is named, or it is not clear which one. */
  act: ActRef | null;
  /** null: no article is named, or several (a list, a range). */
  unit: { article: string; part: string | null; item: string | null } | null;
}

export interface ProvisionRefFormat {
  /** Deterministic; whatever has more than one reading comes back as null. */
  parse(rawRef: string): ParsedProvisionRef;
  /** The exact name, as parse() gives it, of a stored act known by another title; null if the act is not known. */
  nameOfAct?(act: { title: string; number: string | null; adoptedAt?: string | null }): string | null;
}

export interface JurisdictionManifest {
  code: string;
  name: string;
  /** BCP 47 language tag of the documents. */
  language: string;
  /** Postgres text search configuration, e.g. "russian". */
  ftsConfig: string;
  /** Court hierarchy, lowest rank first. */
  courts: CourtLevel[];
  caseNumber: CaseNumberFormat;
  /** Optional list of region names/codes for filters. */
  regions?: string[];
  /** Optional classifier of civil / criminal / administrative proceedings (used to filter search). */
  proceedings?: ProceedingsClassifier;
  /** Optional parser of written references to norms (used to re-link stored cards without a model). */
  provisionRef?: ProvisionRefFormat;
}

export interface SyncOptions {
  /** Only items changed after this date. */
  since?: Date;
  /** Local folder for export-based adapters (К+/Гарант dumps, PDFs). */
  dir?: string;
  limit?: number;
  signal?: AbortSignal;
}

/** Act as returned by a legislation adapter (before persistence). */
export interface RawAct {
  externalId: string;
  kind: string;
  title: string;
  shortTitle?: string;
  number?: string;
  adoptedAt?: string;
  url?: string;
  metadata?: Record<string, unknown>;
}

/** One revision of one provision. */
export interface RawProvisionRevision {
  path: string;
  label: string;
  heading?: string;
  text: string;
  validFrom: string;
  validTo?: string | null;
  revisionRef?: string;
}

export interface LegislationSource {
  /** Adapter id, unique among the jurisdiction's legislation sources, e.g. "pravo-gov", "consultant". */
  id: string;
  name: string;
  fetchActs(opts?: SyncOptions): AsyncIterable<RawAct>;
  fetchRevisions(act: RawAct, opts?: SyncOptions): AsyncIterable<RawProvisionRevision>;
}

/** Pointer to a decision in a practice source. */
export interface PracticeRef {
  externalId: string;
  url?: string;
  /** Local file path for import adapters. */
  path?: string;
  hint?: Record<string, unknown>;
}

export interface RawDecision {
  externalId: string;
  court: string;
  courtCode?: string;
  instance: InstanceLevel;
  docType?: string;
  decisionDate: string;
  caseNumber: string;
  region?: string;
  url?: string;
  /** Plain text after parsing/OCR; offsets of quotes are computed against it. */
  text: string;
  metadata?: Record<string, unknown>;
}

export interface PracticeSourceListOptions extends SyncOptions {
  query?: string;
  domain?: string;
}

export interface PracticeSource {
  id: string;
  name: string;
  list(opts?: PracticeSourceListOptions): AsyncIterable<PracticeRef>;
  fetch(ref: PracticeRef, opts?: { signal?: AbortSignal }): Promise<RawDecision>;
}

export interface JurisdictionPlugin {
  manifest: JurisdictionManifest;
  legislation: LegislationSource[];
  practice: PracticeSource[];
}

// ===========================================================================
// Domain plugins
// ===========================================================================

export interface TaxonomyTopic {
  code: string;
  label: string;
  description?: string;
  subtopics?: TaxonomyTopic[];
}

export const TaxonomyTopicSchema: z.ZodType<TaxonomyTopic> = z.lazy(() =>
  z.object({
    code: z.string(),
    label: z.string(),
    description: z.string().optional(),
    subtopics: z.array(TaxonomyTopicSchema).optional(),
  }),
);

export const TaxonomySchema = z.object({
  topics: z.array(TaxonomyTopicSchema),
  /** Factor vocabulary courts rely on in this domain. */
  factors: z
    .array(z.object({ code: z.string(), label: z.string(), description: z.string().optional() }))
    .default([]),
});
export type Taxonomy = z.infer<typeof TaxonomySchema>;

export const OutcomesSchema = z.object({
  outcomes: z
    .array(
      z.object({
        code: z.string(),
        label: z.string(),
        description: z.string().optional(),
        /** Whether this outcome is "final on the merits" (vs. remand). */
        final: z.boolean().default(true),
      }),
    )
    .min(2),
});
export type Outcomes = z.infer<typeof OutcomesSchema>;

export interface DomainPrompts {
  /** Extra instructions for card extraction (appended to the core extraction prompt). */
  extract: string;
  /** Hints for outcome labeling. */
  outcome?: string;
  /** Hints for building the theoretical scenario map. */
  scenarios?: string;
}

/** Code part of a domain plugin, exported from src/domains/<area>/<slug>/index.ts. */
export interface DomainDefinition {
  slug: string;
  name: string;
  /** Jurisdictions this domain is meant for; empty = any. */
  jurisdictions?: string[];
  /** Domain-specific card fields; merged with BaseCaseCard by the extractor. */
  cardSchema: z.ZodObject;
  prompts: DomainPrompts;
}

export interface DomainPlugin extends DomainDefinition {
  area: string;
  taxonomy: Taxonomy;
  outcomes: Outcomes;
}

// ===========================================================================
// Registry
// ===========================================================================

export interface GeneratedJurisdiction {
  code: string;
  plugin: JurisdictionPlugin;
}

export interface GeneratedDomain {
  slug: string;
  definition: DomainDefinition;
  taxonomy: unknown;
  outcomes: unknown;
}

export class PluginRegistry {
  private readonly jurisdictions = new Map<string, JurisdictionPlugin>();
  private readonly domains = new Map<string, DomainPlugin>();

  registerJurisdiction(code: string, plugin: JurisdictionPlugin): void {
    if (plugin.manifest.code !== code) {
      throw new Error(`Jurisdiction folder "${code}" exports manifest.code "${plugin.manifest.code}"`);
    }
    if (this.jurisdictions.has(code)) throw new Error(`Duplicate jurisdiction "${code}"`);
    // Source ids are unique per kind (a vendor like "consultant" may serve both legislation and practice).
    for (const [kind, list] of [["legislation", plugin.legislation], ["practice", plugin.practice]] as const) {
      const ids = list.map((s) => s.id);
      const dup = ids.find((x, i) => ids.indexOf(x) !== i);
      if (dup) throw new Error(`Jurisdiction "${code}": duplicate ${kind} source id "${dup}"`);
    }
    this.jurisdictions.set(code, plugin);
  }

  registerDomain(entry: GeneratedDomain): void {
    const { slug, definition } = entry;
    if (definition.slug !== slug) {
      throw new Error(`Domain folder "${slug}" exports slug "${definition.slug}"`);
    }
    if (this.domains.has(slug)) throw new Error(`Duplicate domain "${slug}"`);
    const taxonomy = TaxonomySchema.parse(entry.taxonomy);
    const outcomes = OutcomesSchema.parse(entry.outcomes);
    this.domains.set(slug, { ...definition, area: slug.split("/")[0]!, taxonomy, outcomes });
  }

  jurisdiction(code: string): JurisdictionPlugin {
    const p = this.jurisdictions.get(code);
    if (!p) throw new Error(`Unknown jurisdiction "${code}". Known: ${[...this.jurisdictions.keys()].join(", ")}`);
    return p;
  }

  domain(slug: string): DomainPlugin {
    const p = this.domains.get(slug);
    if (!p) throw new Error(`Unknown domain "${slug}". Known: ${[...this.domains.keys()].join(", ")}`);
    return p;
  }

  listJurisdictions(): JurisdictionPlugin[] {
    return [...this.jurisdictions.values()];
  }

  listDomains(): DomainPlugin[] {
    return [...this.domains.values()];
  }

  legislationSource(jurisdiction: string, id: string): LegislationSource {
    const s = this.jurisdiction(jurisdiction).legislation.find((x) => x.id === id);
    if (!s) throw new Error(`Unknown legislation source "${jurisdiction}/${id}"`);
    return s;
  }

  practiceSource(jurisdiction: string, id: string): PracticeSource {
    const s = this.jurisdiction(jurisdiction).practice.find((x) => x.id === id);
    if (!s) throw new Error(`Unknown practice source "${jurisdiction}/${id}"`);
    return s;
  }
}

export function createRegistry(
  jurisdictions: readonly GeneratedJurisdiction[],
  domains: readonly GeneratedDomain[],
): PluginRegistry {
  const r = new PluginRegistry();
  for (const j of jurisdictions) r.registerJurisdiction(j.code, j.plugin);
  for (const d of domains) r.registerDomain(d);
  return r;
}

let defaultRegistry: PluginRegistry | undefined;

/** Registry with every plugin found in src/jurisdictions and src/domains. */
export function getRegistry(): PluginRegistry {
  defaultRegistry ??= createRegistry(generatedJurisdictions, generatedDomains);
  return defaultRegistry;
}
