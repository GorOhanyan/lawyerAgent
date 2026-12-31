import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MARK_END, MARK_START, caseGroupMembers, corpusOverview, listRegions, searchDecisions, snippetParts } from "@/app/_lib/corpus";
import { docParagraphs, parseRuDate, plural, ruDate } from "@/app/_lib/format";
import { D, J, QUOTE, seedCards, type Seed } from "@/core/analytics/fixtures";
import { schema } from "@/core/db";

let seed: Seed;
beforeAll(async () => {
  seed = await seedCards();
  // A decision in another jurisdiction and one in an unregistered domain: never visible.
  await seed.db.insert(schema.jurisdictions).values({ code: "zz", name: "Другая", language: "ru", ftsConfig: "russian", manifest: {} });
  await seed.db.insert(schema.domains).values({ slug: "civil/unknown", area: "civil", name: "Вне реестра", taxonomy: {}, outcomes: {} });
  await seed.db.insert(schema.decisions).values([
    { jurisdiction: "zz", domain: D, court: "Чужой суд", instance: "first", decisionDate: "2022-03-01", caseNumber: "9-1/2022", text: `Решение. ${QUOTE}.`, contentHash: "zz-1", ftsConfig: "russian" },
    { jurisdiction: J, domain: "civil/unknown", court: "Суд вне реестра", instance: "first", decisionDate: "2022-03-01", caseNumber: "9-2/2022", text: `Решение. ${QUOTE}.`, contentHash: "zz-2", ftsConfig: "russian" },
  ]);
});
afterAll(() => seed.close());

const deps = () => ({ db: seed.db });

describe("searchDecisions (decision base, no LLM)", () => {
  it("finds decisions by stemmed words, highlights them and stays inside jurisdiction + registered domains", async () => {
    const res = await searchDecisions({ jurisdiction: J, q: "смежного землепользователя" }, deps());
    expect(res.total).toBe(10);
    expect(res.items.every((i) => i.domain === D)).toBe(true);
    expect(res.items.some((i) => i.court === "Чужой суд" || i.court === "Суд вне реестра")).toBe(false);
    const parts = snippetParts(res.items[0]!.snippet);
    expect(parts.filter((p) => p.hit).map((p) => p.text.toLowerCase())).toEqual(expect.arrayContaining(["смежным", "землепользователем"]));
    expect(parts.map((p) => p.text).join("")).not.toMatch(new RegExp(`[${MARK_START}${MARK_END}]`));
  });

  it("applies court, region, instance and period filters and the domain filter", async () => {
    expect((await searchDecisions({ jurisdiction: J, instance: "appeal" }, deps())).items.map((i) => i.court)).toEqual(["Суд g1b"]);
    expect((await searchDecisions({ jurisdiction: J, court: "g2" }, deps())).total).toBe(1);
    expect((await searchDecisions({ jurisdiction: J, region: "Тверь" }, deps())).items.every((i) => i.region === "Тверь")).toBe(true);
    const period = await searchDecisions({ jurisdiction: J, from: "2022-03-01", to: "2022-04-30" }, deps());
    expect(period.total).toBeGreaterThan(0);
    expect(period.items.every((i) => i.decision_date >= "2022-03-01" && i.decision_date <= "2022-04-30")).toBe(true);
    expect((await searchDecisions({ jurisdiction: J, domain: "civil/housing", q: "граница" }, deps())).total).toBe(0);
    expect((await searchDecisions({ jurisdiction: J, domain: "civil/unknown" }, deps())).total).toBe(0);
  });

  it("matches a case number, paginates, and lists newest first without a query", async () => {
    expect((await searchDecisions({ jurisdiction: J, q: "2-3/2022" }, deps())).items.map((i) => i.case_number)).toEqual(["2-3/2022"]);
    const p1 = await searchDecisions({ jurisdiction: J, pageSize: 4 }, deps());
    const p3 = await searchDecisions({ jurisdiction: J, pageSize: 4, page: 3 }, deps());
    expect([p1.total, p1.pages, p3.page, p3.items.length]).toEqual([10, 3, 3, 2]);
    const dates = p1.items.map((i) => i.decision_date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(p1.items[0]!.snippet).not.toContain(MARK_START);
    expect((await searchDecisions({ jurisdiction: J, pageSize: 4, page: 99 }, deps())).page).toBe(3);
  });
});

describe("corpusOverview / caseGroupMembers", () => {
  it("counts decisions, cases and courts per registered domain, including empty ones", async () => {
    const o = await corpusOverview(J, deps());
    expect([o.total, o.cases, o.courts]).toEqual([10, 9, 10]);
    const land = o.domains.find((d) => d.slug === D)!;
    expect(land).toMatchObject({ decisions: 10, cases: 9 });
    expect(o.domains[0]!.slug).toBe(D);
    expect(o.domains.find((d) => d.slug === "civil/housing")?.decisions).toBe(0);
    expect(o.domains.some((d) => d.slug === "civil/unknown")).toBe(false);
    expect(await listRegions(J, deps())).toEqual(["Москва", "Тверь"]);
  });

  it("returns the other instances of the dispute", async () => {
    const [d] = await seed.db.select().from(schema.decisions).where((await import("drizzle-orm")).eq(schema.decisions.id, seed.decisions.g1a!));
    const members = await caseGroupMembers(d!, deps());
    expect(members.map((m) => m.id)).toEqual([seed.decisions.g1b]);
  });
});

describe("format", () => {
  it("parses and prints Russian dates", () => {
    expect(parseRuDate("30.04.2026")).toBe("2026-04-30");
    expect(parseRuDate("1.2.26")).toBe("2026-02-01");
    expect(parseRuDate("31.02.2026")).toBeNull();
    expect(ruDate("2026-04-30")).toBe("30.04.2026");
    expect([1, 3, 11, 25].map((n) => plural(n, ["решение", "решения", "решений"]))).toEqual(["решение", "решения", "решений", "решений"]);
  });
});

describe("POST /api/query without an LLM key", () => {
  it("answers 503 with a clear message instead of failing inside the pipeline", async () => {
    const { handleQuery } = await import("@/app/_lib/handlers");
    const key = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      const res = await handleQuery(
        new Request("http://t/api/query", { method: "POST", body: JSON.stringify({ text: "Можно ли уточнить границы?", jurisdiction: J, domain: D }) }),
        { db: seed.db },
      );
      expect(res.status).toBe(503);
      expect((await res.json()).message).toMatch(/База решений работает/);
    } finally {
      if (key !== undefined) process.env.OPENROUTER_API_KEY = key;
    }
  });
});

describe("docParagraphs", () => {
  it("keeps the text verbatim and flags a quote that spans paragraphs", () => {
    const text = "РЕШЕНИЕ\n\nСуд установил: граница\nсогласована. Иск удовлетворить.";
    const from = text.indexOf("граница");
    const to = text.indexOf(".") + 1;
    const paras = docParagraphs(text, from, to);
    expect(paras.map((p) => p.parts.map((x) => x.text).join(""))).toEqual(["РЕШЕНИЕ", "Суд установил: граница", "согласована. Иск удовлетворить."]);
    expect(paras.flatMap((p) => p.parts.filter((x) => x.mark).map((x) => x.text)).join("\n")).toBe(text.slice(from, to));
    expect(paras.map((p) => p.start)).toEqual([0, 9, text.indexOf("согласована")]);
  });
});
