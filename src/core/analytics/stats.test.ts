import { describe, expect, it } from "vitest";
import { factorStats, groupVotes, outcomeShares, wilsonInterval } from "./index";
import type { CardForStats } from "./index";

const card = (id: string, group: string, outcome: string | null, extra: Partial<CardForStats> = {}): CardForStats => ({
  cardId: id, decisionId: `d-${id}`, caseGroupId: group, finalOutcome: outcome, factors: [], ...extra,
});

describe("wilsonInterval", () => {
  it.each([
    [5, 10, 0.2366, 0.7634],
    [0, 10, 0, 0.2775],
    [10, 10, 0.7225, 1],
    [1, 1, 0.2065, 1],
    [8, 10, 0.4902, 0.9433],
    [50, 100, 0.4038, 0.5962],
  ])("k=%i n=%i -> [%f, %f]", (k, n, low, high) => {
    const w = wilsonInterval(k, n);
    expect(w.low).toBeCloseTo(low, 3);
    expect(w.high).toBeCloseTo(high, 3);
  });
  it("n = 0 is the uninformative interval; invalid input throws", () => {
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 1 });
    expect(() => wilsonInterval(3, 2)).toThrow(RangeError);
    expect(() => wilsonInterval(-1, 2)).toThrow(RangeError);
  });
  it("honors z", () => {
    const narrow = wilsonInterval(5, 10, 1);
    const wide = wilsonInterval(5, 10, 2.58);
    expect(wide.high - wide.low).toBeGreaterThan(narrow.high - narrow.low);
  });
});

describe("outcomeShares", () => {
  it("matches known shares: 12 groups = 6 granted, 3 denied, 3 partially", () => {
    const cards = [
      ...Array.from({ length: 6 }, (_, i) => card(`g${i}`, `G${i}`, "granted")),
      ...Array.from({ length: 3 }, (_, i) => card(`d${i}`, `D${i}`, "denied")),
      ...Array.from({ length: 3 }, (_, i) => card(`p${i}`, `P${i}`, "partially_granted")),
    ];
    const s = outcomeShares(cards, ["granted", "partially_granted", "denied"]);
    expect(s.map((x) => [x.label, x.n, x.share])).toEqual([["granted", 6, 0.5], ["partially_granted", 3, 0.25], ["denied", 3, 0.25]]);
    const w = wilsonInterval(6, 12);
    expect(s[0]!.ci_low).toBeCloseTo(w.low, 10);
    expect(s[0]!.ci_high).toBeCloseTo(w.high, 10);
    expect(s.reduce((a, x) => a + x.share, 0)).toBeCloseTo(1, 10);
  });

  it("one case = one vote: instances of a group count once, by the final outcome", () => {
    const cards = [
      card("1", "G", "denied"), card("2", "G", "denied"), card("3", "G", "denied"), // three instances of one dispute
      card("4", "H", "granted"),
    ];
    const s = outcomeShares(cards, ["granted", "denied"]);
    expect(s.find((x) => x.label === "denied")).toMatchObject({ n: 1, share: 0.5 });
    expect(groupVotes(cards).excluded.mergedInstances).toBe(2);
  });

  it("disputed / pending / outcome-less cards do not vote and are counted", () => {
    const cards = [
      card("1", "A", "granted"),
      card("2", "B", "denied", { labelStatus: "disputed" }),
      card("3", "C", "denied", { labelStatus: "pending" }),
      card("4", "D", null),
      card("5", "E", "denied", { labelStatus: "human_verified" }),
    ];
    const { votes, excluded } = groupVotes(cards);
    expect(votes).toHaveLength(2);
    expect(excluded).toMatchObject({ disputed: 1, pending: 1, noOutcome: 1 });
    expect(outcomeShares(cards, ["granted", "denied"]).map((x) => x.n)).toEqual([1, 1]);
  });

  it("keeps rare outcomes (n=1) and outcomes unknown to the list; nothing is merged into 'other'", () => {
    const cards = [...Array.from({ length: 9 }, (_, i) => card(`a${i}`, `A${i}`, "denied")), card("r", "R", "weird_outcome")];
    const s = outcomeShares(cards, ["granted", "denied"]);
    expect(s.map((x) => x.label)).toEqual(["denied", "weird_outcome"]);
    expect(s[1]).toMatchObject({ n: 1, share: 0.1 });
  });

  it("empty input gives no shares", () => {
    expect(outcomeShares([], ["granted"])).toEqual([]);
  });
});

describe("factorStats", () => {
  it("counts groups per factor and the outcome distribution among them", () => {
    const cards = [
      card("1", "A", "denied", { factors: ["f1", "f2"] }),
      card("2", "A", "denied", { factors: ["f1"] }), // same group: f1 counted once
      card("3", "B", "granted", { factors: ["f1"] }),
      card("4", "C", "granted", { factors: [] }),
    ];
    const f = factorStats(cards, ["granted", "denied"], { f1: "Фактор 1" });
    expect(f.map((x) => [x.factor, x.n])).toEqual([["f1", 2], ["f2", 1]]);
    expect(f[0]).toMatchObject({ label: "Фактор 1", share: 2 / 3 });
    expect(f[0]!.outcomes.map((o) => [o.label, o.n])).toEqual([["granted", 1], ["denied", 1]]);
    expect(f[1]!.label).toBe("f2"); // rare factor (n=1) is kept
  });
});
