/** Zod contracts of the extraction step; the domain part comes from DomainPlugin.cardSchema. */
import { z } from "zod";
import { BaseCaseCard } from "@/core/types";
import type { Taxonomy, TaxonomyTopic } from "@/plugins/registry";

/** case_cards.schema_version written by this extractor. */
export const CARD_SCHEMA_VERSION = 1;

/** An agreeing council whose weakest member is below this confidence still goes to review. */
export const LOW_CONFIDENCE = 0.6;

/** Longer decisions are sent as head + tail (the operative part is at the end). */
export const MAX_TEXT_CHARS = 120_000;

/** What the extraction model returns. Offsets are NOT requested: code computes them from the quote. */
export const RawFactor = z.object({
  /** Code from the domain factor vocabulary; free-form only if nothing fits. */
  factor: z.string(),
  label: z.string().nullable(),
  /** pro = pushed the court toward the claimant's position, contra = against it. */
  direction: z.enum(["pro", "contra", "neutral"]),
  /** Verbatim fragment of the decision text. */
  quote: z.string(),
});
export type RawFactor = z.infer<typeof RawFactor>;

/** A norm applied by the court: reference as written plus its components for resolution. */
export const RawProvision = z.object({
  raw_ref: z.string(),
  /** Act as written in the decision: short title ("ЖК РФ") or number ("218-ФЗ"). */
  act: z.string().nullable(),
  /** Bare numbers without "ст."/"ч."/"п.": "26", "222.1". */
  article: z.string().nullable(),
  part: z.string().nullable(),
  item: z.string().nullable(),
  /** Verbatim fragment of the decision where the norm is applied. */
  quote: z.string().nullable(),
});
export type RawProvision = z.infer<typeof RawProvision>;

const extractionBase = z.object({
  /** Taxonomy codes (leaf codes preferred). */
  topics: z.array(z.string()),
  /** 2-3 sentences. */
  summary: z.string(),
  /** Claims of the claimant. */
  claims: z.array(z.string()),
  factors: z.array(RawFactor),
  provisions: z.array(RawProvision),
  /** True only if the text itself says this decision was set aside by a higher instance. */
  overturned: z.boolean().nullable(),
});

export type RawExtraction = z.infer<typeof extractionBase> & Record<string, unknown>;

/** Base fields + the domain extension (typed loosely: the domain part is only known at runtime). */
export const extractionSchema = (domainSchema: z.ZodObject) =>
  extractionBase.extend(domainSchema.shape) as unknown as z.ZodType<RawExtraction>;

/** The stored card: BaseCaseCard + the domain extension. */
export const fullCardSchema = (domainSchema: z.ZodObject) => BaseCaseCard.extend(domainSchema.shape);

export type StoredCard = z.infer<typeof BaseCaseCard> & Record<string, unknown>;

/** One council vote on the outcome. */
export const outcomeVoteSchema = (codes: string[]) =>
  z.object({
    /** Outcome code, or null if the text does not allow to determine it. */
    outcome: z.enum(codes as [string, ...string[]]).nullable(),
    /** 0..1 confidence in this outcome. */
    confidence: z.number().min(0).max(1),
  });

/** Topic codes plus all their ancestors (so a filter on a parent topic finds the card). */
export function normalizeTopics(raw: string[], taxonomy: Taxonomy, warnings: string[]): string[] {
  const parent = new Map<string, string | undefined>();
  const walk = (ts: TaxonomyTopic[], p?: string) =>
    ts.forEach((t) => {
      parent.set(t.code, p);
      walk(t.subtopics ?? [], t.code);
    });
  walk(taxonomy.topics);

  const out = new Set<string>();
  for (const code of raw.map((c) => c.trim())) {
    if (!parent.has(code)) {
      warnings.push(`topic "${code}" is not in the taxonomy, dropped`);
      continue;
    }
    for (let c: string | undefined = code; c; c = parent.get(c)) out.add(c);
  }
  return [...out];
}
