import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { getRegistry, type TaxonomyTopic } from "@/plugins/registry";

const DOMAINS = ["civil/land", "civil/housing", "civil/consumer"] as const;
const REQUIRED_OUTCOMES = ["granted", "partially_granted", "denied", "remanded", "dismissed_procedural"];

interface Leaf {
  code: string;
  label: string;
  /** Own text plus the text of ancestors (parents give context to terse leaves). */
  text: string;
}

/** Scenario title + leaf -> does the leaf describe the scenario? Swappable (e.g. for an LLM judge). */
export type ScenarioMatcher = (scenario: string, leaf: Leaf) => boolean;

const STOP = new Set(["иск", "отказ", "отказано", "удовлетворено", "частично", "редкая", "позиция", "суд", "дела", "иска", "либо", "после", "перед", "если", "было", "чтобы", "иной"]);

const stems = (s: string): Set<string> => {
  const out = new Set<string>();
  for (const w of s.toLowerCase().replace(/ё/g, "е").split(/[^a-zа-я0-9.]+/)) {
    const t = w.replace(/^\.+|\.+$/g, "");
    if (!t || STOP.has(t)) continue;
    if (/\d/.test(t)) {
      if (t.length >= 2) out.add(t);
    } else if (t.length >= 4) {
      out.add(t.slice(0, 5));
    }
  }
  return out;
};

/** Default matcher: shared word stems, at least 2 and at least 40% of the scenario's stems. */
export const stemMatcher: ScenarioMatcher = (scenario, leaf) => {
  const a = stems(scenario);
  const b = stems(`${leaf.label} ${leaf.text}`);
  let shared = 0;
  for (const s of a) if (b.has(s)) shared++;
  return shared >= 2 && shared >= Math.ceil(a.size * 0.4);
};

function leaves(topics: TaxonomyTopic[], parentText = ""): Leaf[] {
  return topics.flatMap((t) => {
    const own = `${t.label} ${t.description ?? ""}`;
    return t.subtopics?.length
      ? leaves(t.subtopics, `${parentText} ${own}`)
      : [{ code: t.code, label: t.label, text: `${parentText} ${own}` }];
  });
}

function goldenScenarios(domain: string): string[] {
  const file = join(process.cwd(), "eval/golden", `${domain.replace("/", "-")}.yaml`);
  const doc = parse(readFileSync(file, "utf8")) as { questions: { expected_scenarios: { title: string }[] }[] };
  return doc.questions.flatMap((q) => q.expected_scenarios.map((s) => s.title));
}

/** Scenario titles with no matching taxonomy leaf. */
export function uncoveredScenarios(domain: string, matcher: ScenarioMatcher = stemMatcher): string[] {
  const ls = leaves(getRegistry().domain(domain).taxonomy.topics);
  return goldenScenarios(domain).filter((title) => !ls.some((l) => matcher(title, l)));
}

describe("domain plugins", () => {
  it("registers land, housing and consumer", () => {
    // Other domains (labor, family, contracts, inheritance) have their own tests and no golden set yet.
    expect(
      getRegistry()
        .listDomains()
        .map((d) => d.slug),
    ).toEqual(expect.arrayContaining([...DOMAINS]));
  });

  for (const slug of DOMAINS) {
    describe(slug, () => {
      const d = getRegistry().domain(slug);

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
            walk(t.subtopics ?? [], t.code);
          });
        walk(d.taxonomy.topics);
        expect(new Set(codes).size).toBe(codes.length);
        const f = d.taxonomy.factors.map((x) => x.code);
        expect(new Set(f).size).toBe(f.length);
        expect(f.length).toBeGreaterThan(5);
      });

      it("has prompts and a card schema of nullable fields", () => {
        expect(d.prompts.extract.length).toBeGreaterThan(50);
        expect(d.prompts.outcome?.length).toBeGreaterThan(50);
        const empty = Object.fromEntries(Object.keys(d.cardSchema.shape).map((k) => [k, null]));
        expect(d.cardSchema.safeParse(empty).success).toBe(true);
      });

      it("covers every scenario of the golden set with a taxonomy leaf", () => {
        expect(uncoveredScenarios(slug)).toEqual([]);
      });
    });
  }

  it("the coverage matcher is swappable and can fail", () => {
    expect(uncoveredScenarios("civil/land", () => false).length).toBeGreaterThan(50);
  });
});
