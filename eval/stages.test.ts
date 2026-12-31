import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pipelineProvider, seedCards, D, J, type Seed } from "@/core/analytics/fixtures";
import { createTestClient, testModels } from "@/core/llm/testing";
import { renderMarkdown, runEval } from "./run";
import { createDbStages, type StageDeps } from "./stages";
import type { GoldenItem } from "./types";

const [m1, m2, m3] = testModels.council as [string, string, string];

let seed: Seed;
let deps: StageDeps;
let item: GoldenItem;
beforeAll(async () => {
  seed = await seedCards();
  const ids = Object.values(seed.decisions);
  const { llm } = createTestClient(pipelineProvider());
  deps = {
    db: seed.db,
    llm,
    saturation: {
      expander: async () => ["границы участка"],
      search: async () => ids.map((decisionId, i) => ({ decisionId, score: 1 - i / 100, via: ["fts" as const] })),
      searchProvisions: async () => [],
      filter: async (_q, cands) => cands.map((c) => ({ ...c, p: 0.9 })),
      log: () => {},
      minGain: 0.5,
    },
  };
  item = {
    id: "land-001", jurisdiction: J, domain: D, status: "draft",
    question: "Можно ли уточнить границы участка, если площадь увеличивается более чем на 10%?",
    expected: { provisions: [], positions: [], factors: [], scenarios: [{ title: "Увеличение площади более чем на 10%", factors: [] }] },
  };
});
afterAll(() => seed.close());

describe("core adapters for the eval stages", () => {
  it("retrieval -> ranked decision ids, cut to k", async () => {
    const stages = createDbStages(deps);
    const ids = await stages.retrieval!.retrieve(item, 4);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    expect(Object.values(seed.decisions)).toEqual(expect.arrayContaining(ids));
  });

  it("extraction -> outcome of the council per decision", async () => {
    const vote = { outcome: "denied", confidence: 0.9 };
    const { llm } = createTestClient(pipelineProvider({ [m1]: vote as never, [m2]: vote as never, [m3]: vote as never }));
    const stages = createDbStages({ ...deps, llm });
    const g2 = seed.decisions.g2!;
    expect(await stages.extraction!.labelOutcomes(item, [g2])).toEqual({ [g2]: "denied" });
  });

  it("analytics -> shares keyed by scenario title and s<n>", async () => {
    const shares = await createDbStages(deps).analytics!.shares(item);
    expect(Object.keys(shares)).toEqual(expect.arrayContaining(["s1"]));
    const s1 = shares.s1!;
    expect(s1.denied! + s1.granted!).toBeCloseTo(1);
  });

  it("synthesis -> verified report and decision text from the database", async () => {
    const out = await createDbStages(deps).synthesis!.synthesize(item);
    expect(out.report.scenarios.length).toBeGreaterThan(0);
    expect(await out.decisionText(seed.decisions.g1a!)).toContain("РЕШЕНИЕ g1a");
    expect(await out.decisionText("00000000-0000-4000-8000-000000000000")).toBeUndefined();
  });

  it("runEval with the adapters runs the stages instead of skipping them", async () => {
    const report = await runEval({ stages: createDbStages(deps), limit: 1, jurisdiction: J, domain: D });
    const stage = Object.fromEntries(report.stages!.map((s) => [s.stage, s]));
    expect(stage.synthesis!.reason).toBeUndefined();
    expect(stage.synthesis!.status).toBe("ran");
    expect(renderMarkdown(report)).toContain("synthesis");
  });
});
