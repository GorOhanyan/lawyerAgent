import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { fullCardSchema } from "@/core/extract/schema";
import { OutcomesSchema, TaxonomySchema, getRegistry, type TaxonomyTopic } from "@/plugins/registry";
import { cardSchema } from "./card-schema";

const SLUG = "civil/labor";
const DIR = join(process.cwd(), "src/domains", SLUG);
const REQUIRED_OUTCOMES = ["granted", "partially_granted", "denied", "remanded", "dismissed_procedural"];

/** Темы раздела «трудовые споры» sudact.ru -> листья таксономии, которые их покрывают. */
const SUDACT_COVERAGE: Record<string, string[]> = {
  "trudovoj-dogovor": [
    "employment_relationship.actual_admission",
    "employment_relationship.formalization",
    "dismissal.fixed_term",
    "transfer.unilateral_change",
  ],
  "po-vosstanovleniyu-na-rabote": [
    "dismissal.redundancy_procedure",
    "dismissal.trade_union",
    "dismissal.absenteeism",
    "dismissal.disciplinary_procedure",
    "dismissal.forced_absence_pay",
  ],
  "uvolnenie-nezakonnoe-uvolnenie": [
    "dismissal.own_will_pressure",
    "dismissal.protected_employee",
    "dismissal.limitation_missed",
    "dismissal.wording_change",
  ],
  "grazhdansko-pravovoj-dogovor": [
    "employment_relationship.civil_contract_requalified",
    "employment_relationship.not_proven",
    "employment_relationship.self_employed",
    "employment_relationship.reverse_claim",
  ],
  "po-otpuskam": ["vacation.unused_compensation", "vacation.pay_calculation", "vacation.additional_leave", "vacation.leave_seniority"],
  "prostoj-oplata-vremeni-prostoya": ["downtime.employer_fault", "downtime.external_causes", "downtime.unlawful_suspension"],
  "rastorzhenie-trudovogo-dogovora-po-iniciative-rabo": [
    "dismissal.redundancy_lawful",
    "dismissal.liquidation",
    "dismissal.repeated_misconduct",
    "dismissal.loss_of_trust",
    "dismissal.probation",
  ],
  "po-trudovomu-stazhu": ["work_records.insurance_seniority", "work_records.north_seniority", "work_records.workbook_entries"],
  "materialnaya-otvetstvennost": [
    "material_liability.full_liability_shortage",
    "material_liability.inventory_flaws",
    "material_liability.third_party_damage",
    "material_liability.reduction",
  ],
  "sudebnaya-praktika-po-zarabotnoj-plate": ["wages.unpaid", "wages.delay_interest", "wages.grey_salary", "wages.prosecutor_claim"],
  "po-posobiyam": ["guarantees.severance_pay", "guarantees.sickness_maternity"],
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

  it("covers every sudact labor topic with existing taxonomy leaves", () => {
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
    expect(cardSchema.safeParse({ ...empty, dismissal_ground: "dismissed_somehow" }).success).toBe(false);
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
