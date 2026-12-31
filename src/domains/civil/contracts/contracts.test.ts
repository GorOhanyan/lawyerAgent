import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractionSchema, fullCardSchema, type RawExtraction, type StoredCard } from "@/core/extract/schema";
import { getRegistry, type TaxonomyTopic } from "@/plugins/registry";

const SLUG = "civil/contracts";
const REQUIRED_OUTCOMES = ["granted", "partially_granted", "denied", "remanded", "dismissed_procedural"];
/** Topics of the sudact.ru "Гражданский кодекс" section this domain must cover. */
const REQUIRED_SUDACT_TOPICS = [
  "zloupotreblenie-pravom",
  "priznanie-sdelki-nedejstvitelnoj",
  "upushennaya-vygoda",
  "priznanie-dogovora-nezaklyuchennym",
  "priznanie-dogovora-kupli-prodazhi-nedejstvitelnym",
  "po-kreditam-po-kreditnym-dogovoram-banki-bankovski",
  "mnimye-sdelki",
  "neosnovatelnoe-obogashenie-vzyskanie-neosnovatelno",
  "po-dogovoru-podryada",
  "predvaritelnyj-dogovor",
  "dolg-po-raspiske-po-dogovoru-zajma",
  "iskovaya-davnost-po-srokam-davnosti",
  "pritvornaya-sdelka",
  "vzyskanie-ubytkov",
  "po-dogovoru-postavki",
  "po-dogovoru-dareniya",
  "po-dogovoru-arendy",
  "dogovor-renty",
  "zadatok",
  "poruchitelstvo",
  "po-zalogu-po-dogovoru-zaloga",
  "po-stroitelnomu-podryadu",
  "po-doverennosti",
  "umenshenie-neustojki",
  "dobrosovestnyj-priobretatel",
];

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");

interface CardFixture {
  id: string;
  outcome: string;
  extraction: RawExtraction & {
    factors: { factor: string; label: string | null; direction: string; quote: string }[];
    provisions: { raw_ref: string; quote: string | null }[];
  };
}

const leafCodes = (ts: TaxonomyTopic[]): string[] =>
  ts.flatMap((t) => (t.subtopics?.length ? leafCodes(t.subtopics) : [t.code]));

/** Offsets come from the quote by string search (rule 3), never from the model. */
function toCard(text: string, raw: CardFixture["extraction"], outcome: string) {
  const at = (quote: string) => {
    const start = text.indexOf(quote);
    expect(start, `quote not found verbatim: ${quote}`).toBeGreaterThanOrEqual(0);
    return { start_offset: start, end_offset: start + quote.length };
  };
  return {
    ...raw,
    outcome,
    factors: raw.factors.map((f) => ({ ...f, label: f.label ?? undefined, ...at(f.quote) })),
    provisions: raw.provisions.map((p) => ({ raw_ref: p.raw_ref, ...(p.quote ? { quote: p.quote, ...at(p.quote) } : {}) })),
  };
}

describe(SLUG, () => {
  const d = getRegistry().domain(SLUG);
  const leaves = new Set(leafCodes(d.taxonomy.topics));

  it("is registered for ru", () => {
    expect(d.area).toBe("civil");
    expect(d.jurisdictions).toEqual(["ru"]);
  });

  it("uses the shared closed outcome vocabulary", () => {
    expect(d.outcomes.outcomes.map((o) => o.code)).toEqual(REQUIRED_OUTCOMES);
    expect(d.outcomes.outcomes.find((o) => o.code === "remanded")?.final).toBe(false);
  });

  it("has unique topic and factor codes, and leaf codes prefixed by their parent", () => {
    const codes: string[] = [];
    const walk = (ts: TaxonomyTopic[], parent?: string) =>
      ts.forEach((t) => {
        codes.push(t.code);
        if (parent) expect(t.code.startsWith(`${parent}.`)).toBe(true);
        expect(t.description, t.code).toBeTruthy();
        walk(t.subtopics ?? [], t.code);
      });
    walk(d.taxonomy.topics);
    expect(new Set(codes).size).toBe(codes.length);
    const f = d.taxonomy.factors.map((x) => x.code);
    expect(new Set(f).size).toBe(f.length);
    expect(f.length).toBeGreaterThan(20);
    expect(leaves.size).toBeGreaterThan(80);
  });

  it("has prompts and a card schema of nullable fields", () => {
    expect(d.prompts.extract.length).toBeGreaterThan(50);
    expect(d.prompts.outcome?.length).toBeGreaterThan(50);
    expect(d.prompts.scenarios?.length).toBeGreaterThan(50);
    const empty = Object.fromEntries(Object.keys(d.cardSchema.shape).map((k) => [k, null]));
    expect(d.cardSchema.safeParse(empty).success).toBe(true);
    expect(d.cardSchema.safeParse({ ...empty, contract_type: "mortgage_swap" }).success).toBe(false);
  });

  it("maps every required sudact topic to existing taxonomy leaves", () => {
    const cov = JSON.parse(fixture("sudact-coverage.json")) as { topics: Record<string, { leaves: string[] }> };
    for (const topic of REQUIRED_SUDACT_TOPICS) expect(cov.topics[topic]?.leaves.length, topic).toBeGreaterThan(0);
    for (const [topic, { leaves: ls }] of Object.entries(cov.topics)) {
      expect(ls.filter((l) => !leaves.has(l)), topic).toEqual([]);
    }
  });

  describe("card schema on real sudact decisions", () => {
    const cards = JSON.parse(fixture("cards.json")) as CardFixture[];
    it("has at least two fixtures", () => expect(cards.length).toBeGreaterThanOrEqual(2));

    for (const c of cards) {
      it(c.id, () => {
        const text = fixture(`sudact-${c.id}.txt`);
        // what the extraction model would return passes the structured-output schema
        const raw = extractionSchema(d.cardSchema).parse(c.extraction);
        expect(raw.topics.filter((t) => !leaves.has(t))).toEqual([]);
        const factorCodes = new Set(d.taxonomy.factors.map((f) => f.code));
        expect(c.extraction.factors.filter((f) => !factorCodes.has(f.factor))).toEqual([]);
        expect(d.outcomes.outcomes.map((o) => o.code)).toContain(c.outcome);
        // and the stored card (base + domain extension, offsets from verbatim quotes) is valid
        const card = fullCardSchema(d.cardSchema).parse(toCard(text, c.extraction, c.outcome)) as StoredCard;
        for (const f of card.factors) expect(text.slice(f.start_offset, f.end_offset)).toBe(f.quote);
        expect(d.cardSchema.parse(card)).toMatchObject(
          Object.fromEntries(Object.keys(d.cardSchema.shape).map((k) => [k, c.extraction[k]])),
        );
      });
    }
  });
});
