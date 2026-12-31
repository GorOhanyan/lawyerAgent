import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestClient, testModels } from "@/core/llm/testing";
import { LOW_DATA_THRESHOLD, Report } from "@/core/types";
import {
  analyzeQuery, assignScenarios, buildScenarioMap, computeScenarioStats, discoverScenarios, loadCardsForDecisions,
  mergeScenarios, reportShares, UNASSIGNED_TITLE, wilsonInterval,
} from "./index";
import { parsedQuery, pipelineProvider, seedCards, J, D, T_A, T_B, T_C, type Seed } from "./fixtures";

let seed: Seed;
beforeAll(async () => {
  seed = await seedCards();
});
afterAll(() => seed.close());

const clientDeps = (provider = pipelineProvider()) => {
  const { llm, logger } = createTestClient(provider);
  return { llm, db: seed.db, logger, provider };
};

describe("scenario map (one model per report)", () => {
  it("uses only the first council member and keeps its rare scenarios", async () => {
    const provider = pipelineProvider({
      [testModels.council[0]!]: { items: [{ title: T_A, description: "d", basis: "b", provision_ids: [] }, { title: T_C, description: "редкий", basis: "Пленум", provision_ids: ["not-a-known-id"] }] },
      [testModels.council[1]!]: new Error("must not be called"),
      [testModels.council[2]!]: new Error("must not be called"),
    });
    const map = await buildScenarioMap(parsedQuery(), clientDeps(provider));
    expect(map.map((s) => s.title).sort()).toEqual([T_A, T_C].sort());
    expect(map.find((s) => s.title === T_A)!.basis).toBe("b");
    expect(map.find((s) => s.title === T_C)).toMatchObject({ basis: "Пленум", provisionIds: [], origin: "theory" });
    expect(provider.requests.filter((request) => testModels.council.includes(request.model)).every((request) => request.model === testModels.council[0])).toBe(true);
  });

  it("practice scenarios use the same first model and merge without duplicating titles", async () => {
    const deps = clientDeps();
    const theory = await buildScenarioMap(parsedQuery(), deps);
    const practice = await discoverScenarios(parsedQuery(), ["Фабула 1", "Фабула 2"], deps);
    expect(mergeScenarios(theory, practice).map((s) => s.title)).toEqual([T_A, T_B, T_C]);
    expect(deps.provider.requests.filter((request) => testModels.council.includes(request.model)).every((request) => request.model === testModels.council[0])).toBe(true);
  });
});

describe("assignScenarios (decision model, choice with 'none')", () => {
  it("assigns each card to one scenario; 'none' and low confidence stay empty (never lost)", async () => {
    const deps = clientDeps(
      pipelineProvider({
        [testModels.decision]: (req: { messages: { role: string; content: string }[] }) => {
          const p = req.messages.at(-1)!.content;
          if (p.includes("g5")) return { answer: "s1", p: 0.1 }; // low confidence -> none
          return { answer: p.includes("[A]") ? "s1" : p.includes("[B]") ? "s2" : "none", p: 0.9 };
        },
      }),
    );
    const drafts = mergeScenarios(await buildScenarioMap(parsedQuery(), deps));
    const ids = Object.values(seed.cards);
    const map = await assignScenarios(drafts, ids, { ...deps, q: parsedQuery() });
    expect(map.size).toBe(ids.length);
    expect(map.get(seed.cards.g2!)).toEqual([T_A]);
    expect(map.get(seed.cards.g8!)).toEqual([T_B]);
    expect(map.get(seed.cards.g9!)).toEqual([]);
    expect(map.get(seed.cards.g5!)).toEqual([]);
    expect(deps.logger.records.filter((e) => e.role === "decision").length).toBe(ids.length);
  });

  it("a failing classifier sends the card to 'none' instead of dropping the whole run", async () => {
    const deps = clientDeps(pipelineProvider({ [testModels.decision]: new Error("boom") }));
    const { llm } = createTestClient(deps.provider, { retry: { attempts: 1 } });
    const map = await assignScenarios([{ title: T_A, description: "" }], [seed.cards.g2!], { llm, db: seed.db });
    expect(map.get(seed.cards.g2!)).toEqual([]);
  });
});

describe("computeScenarioStats / analyzeQuery on cards with known shares", () => {
  it("reproduces known shares, merges instances, excludes disputed, reports uncovered / unassigned / low data", async () => {
    const deps = clientDeps();
    const q = parsedQuery();
    const { report, result } = await analyzeQuery({ q, decisionIds: Object.values(seed.decisions), checked: 25 }, deps);

    // schema-valid
    expect(Report.safeParse(report).success).toBe(true);

    const a = report.scenarios.find((s) => s.title === T_A)!;
    // groups g1..g6 vote (g1 has two instances; g7 is disputed and excluded): 4 denied, 2 granted
    expect(a.n).toBe(6);
    const denied = a.outcomes.find((o) => o.label === "denied")!;
    expect(denied).toMatchObject({ n: 4 });
    expect(denied.share).toBeCloseTo(4 / 6, 10);
    expect(denied.ci_low).toBeCloseTo(wilsonInterval(4, 6).low, 10);
    expect(denied.ci_high).toBeCloseTo(wilsonInterval(4, 6).high, 10);
    expect(a.outcomes.find((o) => o.label === "granted")).toMatchObject({ n: 2 });
    expect(a.low_data).toBeUndefined();
    expect(a.n).toBeGreaterThanOrEqual(LOW_DATA_THRESHOLD);

    // factors: boundary_agreed in g1 (two cards, once), g2, g5 -> 3 of 6
    const f = a.factors.find((x) => x.factor === "boundary_agreed")!;
    expect(f).toMatchObject({ n: 3, share: 0.5 });
    expect(f.outcomes.map((o) => [o.label, o.n]).sort()).toEqual([["denied", 2], ["granted", 1]]);

    // rare position and low data are flagged, shown as their own row
    const b = report.scenarios.find((s) => s.title === T_B)!;
    expect(b).toMatchObject({ n: 1, rare: true, low_data: true });
    expect(report.limitations.low_data).toEqual(expect.arrayContaining([T_B]));

    // card that fits nowhere: explicit row, not lost, not "other"
    const un = report.scenarios.find((s) => s.title === UNASSIGNED_TITLE)!;
    expect(un.n).toBe(1);
    expect(result.unassigned).toBe(1);

    // theory scenario without cases
    expect(report.uncovered_scenarios.map((u) => u.title)).toEqual([T_C]);
    expect(report.uncovered_scenarios[0]!.basis).toContain("218-ФЗ");

    // limitations
    const lim = report.limitations;
    expect(lim.checked).toBe(25);
    expect(lim.relevant).toBe(8); // g1..g6, g8, g9
    expect(lim.notes.join(" ")).toMatch(/1 карточек со спорной разметкой/);
    expect(lim.notes.join(" ")).toMatch(/1 карточек — решения других инстанций/);
    expect(lim.regions.length).toBeGreaterThan(0);
    expect(lim.period.from).not.toBeNull();

    // every claim has a source; examples are verbatim by string comparison
    expect(report.claims.length).toBeGreaterThan(0);
    expect(report.claims.every((c) => c.sources.length >= 1)).toBe(true);
    const cards = await loadCardsForDecisions(Object.values(seed.decisions), { jurisdiction: J, domain: D }, deps);
    const text = new Map(cards.map((c) => [c.decisionId, c.text]));
    for (const s of report.scenarios) {
      for (const e of s.examples) expect(text.get(e.case_id)!.slice(e.offset, e.offset + e.quote.length)).toBe(e.quote);
    }
    expect(a.examples.length).toBeGreaterThan(0);
  });

  it("no cases at all: every theory scenario is uncovered, 'по базе установить нельзя'", async () => {
    const deps = clientDeps();
    const { report } = await analyzeQuery({ q: parsedQuery(), decisionIds: [] }, deps);
    expect(report.scenarios).toEqual([]);
    expect(report.uncovered_scenarios.map((u) => u.title).sort()).toEqual([T_A, T_B, T_C].sort());
    expect(report.limitations.relevant).toBe(0);
    expect(report.limitations.notes.join(" ")).toContain("По базе установить нельзя");
    expect(Report.safeParse(report).success).toBe(true);
  });

  it("a case group split over scenarios by instance still votes once (plurality)", async () => {
    const deps = clientDeps();
    const assignment = new Map<string, string[]>([
      [seed.cards.g1a!, [T_A]],
      [seed.cards.g1b!, [T_B]],
      [seed.cards.g2!, [T_B]],
    ]);
    const r = await computeScenarioStats({ q: parsedQuery(), scenarios: [{ title: T_A, description: "" }, { title: T_B, description: "" }], assignment, deps });
    expect(r.scenarios.reduce((a, s) => a + s.n, 0)).toBe(2); // g1 once, g2 once
    // g1: 1:1 tie between its two cards -> the earlier scenario of the map (A); g2 -> B
    expect(r.scenarios.map((s) => [s.title, s.n]).sort()).toEqual([[T_A, 1], [T_B, 1]].sort());
  });

  it("reportShares gives the eval AnalyticsStage shape", async () => {
    const deps = clientDeps();
    const { report } = await analyzeQuery({ q: parsedQuery(), decisionIds: Object.values(seed.decisions) }, deps);
    const shares = reportShares(report);
    expect(shares[T_A]!.denied).toBeCloseTo(4 / 6, 10);
    expect(shares.s1).toEqual(shares[report.scenarios[0]!.title]);
  });
});
