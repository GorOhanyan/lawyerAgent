import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NotImplementedError } from "@/core/errors";
import type { Report } from "@/core/types";
import {
  exitCode,
  limitationsIssues,
  loadGolden,
  outcomeAccuracy,
  recallAtK,
  renderMarkdown,
  runEval,
  shareDeviation,
  writeReport,
} from "./run";
import type { EvalStages, GoldenItem } from "./types";

const CASE_A = "11111111-1111-4111-8111-111111111111";
const CASE_B = "22222222-2222-4222-8222-222222222222";
const TEXTS: Record<string, string> = { [CASE_A]: "Суд установил границы участка по акту.", [CASE_B]: "В иске отказано." };

function question(id: string, status: "draft" | "lawyer_reviewed", extra = ""): string {
  return `  - id: ${id}
    domain: civil/land
    status: ${status}
    title: t
    query: как установить границы участка
    applicable_provisions:
      - {act: ЗК РФ, article: "11.9", part: null, valid_from: null, valid_to: null, confidence: high}
    supreme_court_positions: []
    expected_scenarios:
      - {id: s1, title: Уточнение границ участка, description: d, typical_outcomes: [a], key_factors: [акт согласования], frequency: common}
      - {id: s2, title: Самовольная постройка снос, description: d, typical_outcomes: [a], key_factors: [x], frequency: rare}
    must_mention: [x]
    known_pitfalls: [y]
${extra}`;
}

async function goldenDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "golden-"));
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body);
  return dir;
}

const header = "version: 1\njurisdiction: ru\ndomain: civil/land\nquestions:\n";

function report(overrides: Partial<Report> = {}): Report {
  return {
    query: "q",
    jurisdiction: "ru",
    domain: "civil/land",
    scenarios: [
      {
        title: "Уточнение границ участка",
        n: 7,
        outcomes: [],
        factors: [],
        examples: [
          { case_id: CASE_A, quote: "установил границы", offset: 4 },
          { case_id: CASE_B, quote: "отказано", offset: 7 },
        ],
      },
    ],
    uncovered_scenarios: [{ title: "Самовольная постройка: снос", sources: [] }],
    limitations: { checked: 20, relevant: 10, period: { from: null, to: null }, regions: [], instances: [], missing_sources: [], low_data: [], notes: [] },
    claims: [
      { text: "ok", sources: [{ kind: "stat", path: "scenario[0].n" }] },
      { text: "bad", sources: [] },
    ],
    ...overrides,
  };
}

describe("loadGolden", () => {
  it("loads the real golden set with 40 draft questions", async () => {
    const items = await loadGolden();
    expect(items).toHaveLength(40);
    expect(items.every((i) => i.status === "draft" && i.referenceStats === null)).toBe(true);
    expect(items.reduce((a, i) => a + (i.needCheck ?? 0), 0)).toBe(104);
  });

  it("names the question id on an invalid question", async () => {
    const dir = await goldenDir({ "a.yaml": header + question("land-001", "draft").replace("query: как установить границы участка", "query: ''") });
    await expect(loadGolden(dir)).rejects.toThrow(/land-001 \(a\.yaml\).*query/);
  });

  it("reports YAML syntax errors with the file name", async () => {
    const dir = await goldenDir({ "bad.yaml": "questions: [unclosed" });
    await expect(loadGolden(dir)).rejects.toThrow(/bad\.yaml: YAML parse error/);
  });

  it("rejects duplicate ids and lawyer_reviewed without review", async () => {
    const dup = await goldenDir({ "a.yaml": header + question("land-001", "draft") + question("land-001", "draft") });
    await expect(loadGolden(dup)).rejects.toThrow(/land-001.*duplicate/);
    const rev = await goldenDir({ "a.yaml": header + question("land-002", "lawyer_reviewed") });
    await expect(loadGolden(rev)).rejects.toThrow(/land-002.*review/);
  });
});

describe("metric functions", () => {
  it("recall@k respects k and returns null without gold", () => {
    expect(recallAtK(["a", "b", "c"], ["a", "c"], 2)).toBe(0.5);
    expect(recallAtK(["a"], [], 5)).toBeNull();
  });
  it("outcome accuracy counts a missing prediction as wrong", () => {
    expect(outcomeAccuracy({ a: "x" }, { a: "x", b: "y" })).toBe(0.5);
  });
  it("share deviation is the mean absolute difference", () => {
    expect(shareDeviation({ s1: { win: 0.5 } }, { s1: { win: 0.7, lose: 0.3 } })).toBeCloseTo((0.2 + 0.3) / 2);
    expect(shareDeviation({}, {})).toBeNull();
  });
  it("limitations issues flag missing low_data and empty-report notes", () => {
    expect(limitationsIssues(report())).toEqual([]);
    expect(limitationsIssues(report({ scenarios: [{ ...report().scenarios[0]!, n: 2 }] })).join()).toMatch(/low_data/);
    expect(limitationsIssues(report({ scenarios: [] })).join()).toMatch(/по базе установить нельзя/);
  });
});

describe("runEval", () => {
  it("skips every stage on the real set without crashing", async () => {
    const r = await runEval({ limit: 5 });
    expect(r.items).toHaveLength(5);
    expect(r.stages?.every((s) => s.status === "skipped" && s.reason)).toBe(true);
    const draft = r.byStatus.draft!;
    expect(draft.items).toBe(5);
    for (const v of [draft.recallAtK, draft.outcomeAccuracy, draft.quoteAccuracy, draft.shareDeviation, draft.scenarioCompleteness, draft.unsourcedClaims, draft.limitationsCorrect]) {
      expect(v).toBeNull();
    }
    expect(r.byStatus.lawyer_reviewed).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("NaN");
  });

  it("treats NotImplementedError stubs as skipped and other errors as failed", async () => {
    const stages: EvalStages = {
      retrieval: { retrieve: () => Promise.reject(new NotImplementedError("retrieve", "retrieval")) },
      synthesis: { synthesize: () => Promise.reject(new Error("boom")) },
    };
    const dir = await goldenDir({ "a.yaml": header + question("land-001", "draft", "    relevant_case_ids: [x]\n") });
    const r = await runEval({ dir, stages });
    expect(r.stages?.find((s) => s.stage === "retrieval")).toMatchObject({ status: "skipped" });
    expect(r.items[0]!.notes?.join()).toMatch(/стадия synthesis упала: Error: boom/);
    expect(r.stages?.find((s) => s.stage === "synthesis")).toMatchObject({ status: "failed" });
    expect(r.byStatus.draft!.skipped?.quoteAccuracy).toBe("стадия synthesis упала: Error: boom");
    expect(r.byStatus.draft!.skipped?.recallAtK).toMatch(/стадия не реализована/);
    expect(exitCode(r)).toBe(1);
  });

  it("fails a stage that threw on every question it was run for, not one that failed only partly", async () => {
    const dir = await goldenDir({
      "a.yaml": header + question("land-001", "draft", "    relevant_case_ids: [x]\n") + question("land-002", "draft"),
    });
    const broken = await runEval({ dir, stages: { retrieval: { retrieve: () => Promise.reject(new Error("a |\nb")) } } });
    expect(broken.stages?.find((s) => s.stage === "retrieval")).toMatchObject({ status: "failed", reason: expect.stringContaining("1/2") });
    expect(exitCode(broken)).toBe(1);
    expect(renderMarkdown(broken)).toContain("Error: a \\| b");

    let calls = 0;
    const flaky = await runEval({
      dir,
      stages: { synthesis: { synthesize: async () => (calls++ ? Promise.reject(new Error("boom")) : { report: report(), decisionText: (id) => TEXTS[id] }) } },
    });
    expect(flaky.stages?.find((s) => s.stage === "synthesis")?.status).toBe("partial");
    expect(exitCode(flaky)).toBe(0);
    expect(renderMarkdown(flaky)).toContain("1.000 (1 из 2)");
  });

  it("shortens a long error and keeps its cause", async () => {
    const dir = await goldenDir({ "a.yaml": header + question("land-001", "draft") });
    const error = new Error("q".repeat(1000), { cause: new Error("connect ECONNREFUSED") });
    const r = await runEval({ dir, stages: { synthesis: { synthesize: () => Promise.reject(error) } } });
    const reason = r.byStatus.draft!.skipped!.quoteAccuracy!;
    expect(reason).toContain("ECONNREFUSED");
    expect(reason.length).toBeLessThan(300);
  });

  it("says that a report without quotes had nothing to measure", async () => {
    const dir = await goldenDir({ "a.yaml": header + question("land-001", "draft") });
    const empty = report({ scenarios: [], claims: [] });
    const r = await runEval({ dir, stages: { synthesis: { synthesize: async () => ({ report: empty, decisionText: () => undefined }) } } });
    expect(r.byStatus.draft!.skipped?.quoteAccuracy).toMatch(/нечего измерять/);
  });

  it.each([
    ["no stages", {} as EvalStages],
    [
      "fake stages",
      {
        retrieval: { retrieve: async () => [CASE_A] },
        extraction: { labelOutcomes: async () => ({}) },
        analytics: { shares: async () => ({}) },
        synthesis: { synthesize: async () => ({ report: report(), decisionText: (id: string) => TEXTS[id] }) },
      } satisfies EvalStages,
    ],
  ])("reports the metrics without golden data on the real set as not measured (%s)", async (_name, stages) => {
    const r = await runEval({ stages });
    const md = renderMarkdown(r);
    const summary = md.slice(md.indexOf("## Что не измерено"), md.indexOf("## Стадии"));
    for (const [metric, field] of [
      ["recallAtK", "relevant_case_ids"],
      ["outcomeAccuracy", "case_outcomes"],
      ["shareDeviation", "reference_stats"],
    ] as const) {
      const reason = `не измерено, нет эталона: ${field}`;
      expect(r.byStatus.draft![metric]).toBeNull();
      expect(r.byStatus.draft!.measured[metric]).toBe(0);
      expect(r.byStatus.draft!.skipped?.[metric]).toBe(reason);
      expect(summary).toContain(reason);
      expect(md).toContain(`| не измерено | ${reason} |`);
    }
    expect(exitCode(r)).toBe(0);
  });

  it("computes metrics on fake stages and splits them by status", async () => {
    const dir = await goldenDir({
      "a.yaml":
        header +
        question(
          "land-001",
          "draft",
          `    relevant_case_ids: ["${CASE_A}", "${CASE_B}"]\n    case_outcomes: {"${CASE_A}": granted, "${CASE_B}": denied}\n    reference_stats: {s1: {granted: 0.5, denied: 0.5}}\n`,
        ) +
        question("land-002", "lawyer_reviewed", `    review: {reviewed_by: Иванов И.И., reviewed_at: "2026-11-20"}\n`),
    });
    const stages: EvalStages = {
      retrieval: { retrieve: async (item) => (item.id === "land-001" ? ["zzz", CASE_A] : []) },
      extraction: { labelOutcomes: async () => ({ [CASE_A]: "granted", [CASE_B]: "granted" }) },
      analytics: { shares: async () => ({ s1: { granted: 0.7, denied: 0.3 } }) },
      synthesis: {
        synthesize: async (item) => ({
          // land-002: every quote broken (wrong offset), no scenarios
          report: item.id === "land-001" ? report() : report({ scenarios: [], uncovered_scenarios: [], claims: [] }),
          decisionText: (id) => TEXTS[id],
        }),
      },
    };
    const r = await runEval({ dir, stages, k: 2 });
    const [a, b] = r.items;
    expect(a!.metrics).toMatchObject({
      recallAtK: 0.5,
      outcomeAccuracy: 0.5,
      quoteAccuracy: 1,
      scenarioCompleteness: 1,
      unsourcedClaims: 1,
      limitationsCorrect: 1,
    });
    expect(a!.metrics.shareDeviation).toBeCloseTo(0.2);
    // land-002 has no gold labels -> label-based metrics are null, report metrics still computed
    expect(b!.metrics).toMatchObject({ recallAtK: null, outcomeAccuracy: null, shareDeviation: null, scenarioCompleteness: 0, limitationsCorrect: 0 });
    expect(b!.skipped?.shareDeviation).toMatch(/reference_stats/);

    expect(r.byStatus.draft).toMatchObject({ items: 1, recallAtK: 0.5, scenarioCompleteness: 1, unsourcedClaims: 1 });
    expect(r.byStatus.lawyer_reviewed).toMatchObject({ items: 1, scenarioCompleteness: 0, limitationsCorrect: 0, recallAtK: null });
    expect(r.stages?.find((s) => s.stage === "retrieval")?.status).toBe("partial");
  });

  it("flags non-verbatim quotes", async () => {
    const dir = await goldenDir({ "a.yaml": header + question("land-001", "draft") });
    const bad = report({
      scenarios: [{ ...report().scenarios[0]!, examples: [{ case_id: CASE_A, quote: "установил границы", offset: 0 }, { case_id: CASE_B, quote: "отказано", offset: 7 }] }],
    });
    const r = await runEval({ dir, stages: { synthesis: { synthesize: async () => ({ report: bad, decisionText: (id) => TEXTS[id] }) } } });
    expect(r.items[0]!.metrics.quoteAccuracy).toBe(0.5);
  });
});

describe("report output", () => {
  it("writes json + md with stages and skipped reasons", async () => {
    const r = await runEval({ limit: 2 });
    const out = await mkdtemp(path.join(os.tmpdir(), "reports-"));
    const files = await writeReport(r, out);
    expect(JSON.parse(await readFile(files.json, "utf8")).items).toHaveLength(2);
    const md = await readFile(files.md, "utf8");
    expect(md).toContain("## Стадии");
    expect(md).toContain("не измерено, нет эталона: relevant_case_ids");
    expect(md).toContain("стадия не подключена");
    expect(renderMarkdown(r)).toContain("Метрики: draft");
  });

  it("GoldenItem type stays usable by hand-built items", () => {
    const item: GoldenItem = {
      id: "x",
      jurisdiction: "ru",
      domain: "civil/land",
      question: "q",
      status: "draft",
      expected: { provisions: [], positions: [], scenarios: [{ title: "t", factors: [] }], factors: [] },
    };
    expect(item.id).toBe("x");
  });
});
