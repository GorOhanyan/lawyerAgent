import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { fullCardSchema } from "@/core/extract/schema";
import { OutcomesSchema, TaxonomySchema, getRegistry, type TaxonomyTopic } from "@/plugins/registry";
import { cardSchema } from "./card-schema";

const SLUG = "civil/family";
const DIR = join(process.cwd(), "src/domains", SLUG);
const REQUIRED_OUTCOMES = ["granted", "partially_granted", "denied", "remanded", "dismissed_procedural"];

/** Темы раздела «семейные споры» sudact.ru -> листья таксономии, которые их покрывают. */
const SUDACT_COVERAGE: Record<string, string[]> = {
  "alimenty-v-tverdoj-denezhnoj-summe": [
    "child_alimony.fixed_sum",
    "child_alimony.fixed_sum_reduced",
    "child_alimony.mixed",
    "child_alimony.change_form",
  ],
  "razdel-imushestva-pri-razvode": [
    "property_division.equal_shares",
    "property_division.unequal_shares",
    "property_division.personal_property",
    "property_division.mortgage_payments",
    "property_division.maternity_capital",
    "property_division.joint_debts",
    "property_division.monetary_compensation",
  ],
  "lishenie-roditelskih-prav-otca": [
    "parental_rights.alimony_evasion",
    "parental_rights.upbringing_evasion",
    "parental_rights.alcohol_abuse",
    "parental_rights.denied_warning",
    "parental_rights.restriction",
    "parental_rights.alimony_on_deprivation",
  ],
  "po-alimentam-neustojka-po-alimentam-umenshenie-ali": [
    "alimony_obligations.reduction",
    "alimony_obligations.reduction_denied",
    "alimony_obligations.penalty_115",
    "alimony_obligations.debt_amount",
    "alimony_obligations.debt_release",
  ],
  "poryadok-obsheniya-s-rebenkom": [
    "contact_order.schedule_set",
    "contact_order.schedule_modified",
    "contact_order.harm_to_child",
    "contact_order.relatives",
  ],
  "opredelenie-mesta-zhitelstva-rebenka": [
    "child_residence.with_claimant",
    "child_residence.status_quo",
    "child_residence.child_opinion",
    "child_residence.by_agreement",
  ],
  "po-usynovleniyu": ["adoption.step_parent", "adoption.without_consent", "adoption.relatives_guardians", "adoption.cancellation"],
  "ustanovlenie-otcovstva": [
    "parentage.establish_dna",
    "parentage.dna_evasion",
    "parentage.recognition_deceased",
    "parentage.challenge",
    "parentage.with_alimony",
  ],
  "po-pravam-rebenka": [
    "child_rights.property_transactions",
    "child_rights.maternity_capital_shares",
    "child_rights.serviceman_parent_payments",
    "child_rights.guardianship",
  ],
  "po-razvodu": ["marriage.mutual_consent", "marriage.no_consent_reconciliation", "marriage.restriction_17", "marriage.combined_claims"],
};

interface Fixture {
  source: { sudact_id: string; sudact_topics: string[] };
  excerpt: string;
  card: Record<string, unknown> & {
    topics: string[];
    outcome: string;
    factors: { factor: string; quote: string; start_offset: number; end_offset: number }[];
    provisions: { quote?: string; start_offset?: number; end_offset?: number }[];
  };
}

const codesOf = (ts: TaxonomyTopic[]): string[] => ts.flatMap((t) => [t.code, ...codesOf(t.subtopics ?? [])]);
const leavesOf = (ts: TaxonomyTopic[]): TaxonomyTopic[] =>
  ts.flatMap((t) => (t.subtopics?.length ? leavesOf(t.subtopics) : [t]));
const fixtures = (): Fixture[] =>
  readdirSync(join(DIR, "fixtures"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(DIR, "fixtures", f), "utf8")) as Fixture);

describe(SLUG, () => {
  const d = getRegistry().domain(SLUG);
  const codes = codesOf(d.taxonomy.topics);

  it("is registered for ru", () => {
    expect(d.area).toBe("civil");
    expect(d.jurisdictions).toEqual(["ru"]);
    expect(getRegistry().listDomains().map((x) => x.slug)).toContain(SLUG);
  });

  it("yaml files validate against the registry schemas", () => {
    const yaml = (f: string) => parse(readFileSync(join(DIR, f), "utf8")) as unknown;
    expect(TaxonomySchema.safeParse(yaml("taxonomy.yaml")).success).toBe(true);
    expect(OutcomesSchema.safeParse(yaml("outcomes.yaml")).success).toBe(true);
  });

  it("uses the shared closed outcome vocabulary", () => {
    expect(d.outcomes.outcomes.map((o) => o.code)).toEqual(REQUIRED_OUTCOMES);
    expect(d.outcomes.outcomes.find((o) => o.code === "remanded")?.final).toBe(false);
  });

  it("has unique prefixed codes, described leaves and a factor vocabulary", () => {
    expect(new Set(codes).size).toBe(codes.length);
    const walk = (ts: TaxonomyTopic[], parent?: string): void =>
      ts.forEach((t) => {
        if (parent) expect(t.code.startsWith(`${parent}.`)).toBe(true);
        walk(t.subtopics ?? [], t.code);
      });
    walk(d.taxonomy.topics);
    const leaves = leavesOf(d.taxonomy.topics);
    expect(leaves.length).toBeGreaterThanOrEqual(40);
    for (const l of leaves) expect(l.description?.length ?? 0, l.code).toBeGreaterThan(30);
    const f = d.taxonomy.factors.map((x) => x.code);
    expect(new Set(f).size).toBe(f.length);
    expect(f.length).toBeGreaterThan(15);
  });

  it("covers every sudact family topic with existing taxonomy leaves", () => {
    const leafCodes = new Set(leavesOf(d.taxonomy.topics).map((l) => l.code));
    for (const [topic, mapped] of Object.entries(SUDACT_COVERAGE)) {
      expect(mapped.length, topic).toBeGreaterThan(0);
      for (const c of mapped) expect(leafCodes.has(c), `${topic} -> ${c}`).toBe(true);
    }
  });

  it("has prompts and a card schema of nullable fields", () => {
    expect(d.cardSchema).toBe(cardSchema);
    expect(d.prompts.extract.length).toBeGreaterThan(50);
    expect(d.prompts.outcome?.length).toBeGreaterThan(50);
    expect(d.prompts.scenarios?.length).toBeGreaterThan(50);
    const empty = Object.fromEntries(Object.keys(cardSchema.shape).map((k) => [k, null]));
    expect(cardSchema.safeParse(empty).success).toBe(true);
    expect(cardSchema.safeParse({ ...empty, alimony_form: "in_kind_only" }).success).toBe(false);
  });

  describe("cards of real sudact decisions", () => {
    const all = fixtures();
    it("has at least two fixtures", () => expect(all.length).toBeGreaterThanOrEqual(2));

    for (const fx of all) {
      it(`${fx.source.sudact_id} validates as a stored card`, () => {
        const parsed = fullCardSchema(cardSchema).safeParse(fx.card);
        expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
        expect(REQUIRED_OUTCOMES).toContain(fx.card.outcome);
        for (const t of fx.card.topics) expect(codes).toContain(t);
        const factorCodes = d.taxonomy.factors.map((f) => f.code);
        for (const f of fx.card.factors) {
          expect(factorCodes).toContain(f.factor);
          expect(fx.excerpt.slice(f.start_offset, f.end_offset)).toBe(f.quote);
        }
        for (const p of fx.card.provisions)
          if (p.quote) expect(fx.excerpt.slice(p.start_offset, p.end_offset)).toBe(p.quote);
        for (const t of fx.source.sudact_topics) expect(Object.keys(SUDACT_COVERAGE)).toContain(t);
      });
    }
  });
});
