import { describe, expect, it } from "vitest";
import { computeGroup, type GroupCard } from "./final-outcome";

const isFinal = (_d: string, o: string) => o !== "remanded";
const card = (id: string, instance: GroupCard["instance"], decisionDate: string, outcome: string | null, extractedOverturned: boolean | null = null): GroupCard => ({
  id, domain: "civil/housing", instance, decisionDate, outcome, extractedOverturned,
});

describe("computeGroup", () => {
  it("single card: its own outcome, overturned from the text", () => {
    const r = computeGroup([card("a", "first", "2021-01-01", "granted")], isFinal);
    expect(r.finalOutcome).toBe("granted");
    expect(r.overturned.get("a")).toBeNull();
  });

  it("appeal reverses the first instance: final = appeal, first is overturned", () => {
    const r = computeGroup([card("f", "first", "2021-01-01", "granted"), card("a", "appeal", "2021-06-01", "denied")], isFinal);
    expect(r.finalOutcome).toBe("denied");
    expect(r.overturned.get("f")).toBe(true);
    expect(r.overturned.get("a")).toBeNull();
  });

  it("appeal upholds: not overturned", () => {
    const r = computeGroup([card("f", "first", "2021-01-01", "denied"), card("a", "appeal", "2021-06-01", "denied")], isFinal);
    expect(r.finalOutcome).toBe("denied");
    expect(r.overturned.get("f")).toBe(false);
  });

  it("a remand is not final: the re-hearing decides; the remanded act and the original are overturned", () => {
    const r = computeGroup(
      [
        card("f1", "first", "2021-01-01", "denied"),
        card("a", "appeal", "2021-05-01", "remanded"),
        card("f2", "first", "2021-09-01", "granted"),
      ],
      isFinal,
    );
    expect(r.finalOutcome).toBe("granted");
    expect(r.overturned.get("f1")).toBe(true);
    expect(r.overturned.get("f2")).toBeNull(); // the appeal predates the re-hearing
  });

  it("a remand without a re-hearing in the database: the act it set aside is not the final outcome", () => {
    const r = computeGroup(
      [
        card("f", "first", "2021-01-01", "granted"),
        card("a", "appeal", "2021-05-01", "denied"),
        card("c", "cassation", "2021-09-01", "remanded"),
      ],
      isFinal,
    );
    expect(r.finalOutcome).toBeNull();
    expect(r.overturned.get("f")).toBe(true);
    expect(r.overturned.get("a")).toBe(true);
  });

  it("a cassation remand: the new first instance and the new appeal decide, not the annulled appeal", () => {
    const annulled = [card("f1", "first", "2021-01-01", "granted"), card("a1", "appeal", "2021-05-01", "denied"), card("c", "cassation", "2021-09-01", "remanded")];
    const f2 = card("f2", "first", "2022-02-01", "partially_granted");
    expect(computeGroup([...annulled, f2], isFinal).finalOutcome).toBe("partially_granted");
    expect(computeGroup([...annulled, f2, card("a2", "appeal", "2022-06-01", "granted")], isFinal).finalOutcome).toBe("granted");
  });

  it("a remand annuls an earlier act of its own level, but not a later or a higher one", () => {
    const remand = card("r", "cassation", "2021-09-01", "remanded");
    expect(computeGroup([card("c", "cassation", "2021-03-01", "denied"), remand], isFinal).finalOutcome).toBeNull();
    expect(computeGroup([card("c", "cassation", "2022-03-01", "denied"), remand], isFinal).finalOutcome).toBe("denied");
    expect(computeGroup([card("s", "supreme", "2021-03-01", "denied"), remand], isFinal).finalOutcome).toBe("denied");
  });

  it("the outcome is unknown while the deciding act has no reliable label", () => {
    const first = card("f", "first", "2021-01-01", "granted");
    expect(computeGroup([first, card("a", "appeal", "2021-06-01", null)], isFinal).finalOutcome).toBeNull();
    expect(computeGroup([first, { ...card("a", "appeal", "2021-06-01", null), rejected: true }], isFinal).finalOutcome).toBe("granted");
  });

  it("highest instance wins over a later lower one; an unlabeled act below it does not matter", () => {
    const r = computeGroup(
      [card("f", "first", "2022-01-01", "granted"), card("c", "cassation", "2021-12-01", "denied"), card("p", "appeal", "2021-06-01", null)],
      isFinal,
    );
    expect(r.finalOutcome).toBe("denied");
  });

  it("only remands / nothing labeled: null", () => {
    expect(computeGroup([card("a", "appeal", "2021-05-01", "remanded")], isFinal).finalOutcome).toBeNull();
    expect(computeGroup([card("a", "first", "2021-05-01", null)], isFinal).finalOutcome).toBeNull();
  });

  it("a true flag from the text always wins", () => {
    const r = computeGroup([card("f", "first", "2021-01-01", "denied", true), card("a", "appeal", "2021-06-01", "denied")], isFinal);
    expect(r.overturned.get("f")).toBe(true);
  });
});
