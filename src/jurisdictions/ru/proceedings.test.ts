import { describe, expect, it } from "vitest";
import { manifest } from "./manifest";
import { proceedings as p } from "./proceedings";

describe("ru proceedings classifier", () => {
  it("bare truncated number is judged by its prefix", () => {
    expect(p.classify({ caseNumber: "1-10/2026" })).toEqual({ type: "criminal", caseNumber: "1-10/2026" });
  });
  it("recovers full number from title", () => {
    expect(p.classify({ caseNumber: "1-10/2026", title: "Решение № 2-1-10/2026 ~ М-1/2026" })).toEqual({
      type: "civil",
      caseNumber: "2-1-10/2026",
    });
  });
  it("recovers from text head", () => {
    expect(p.classify({ caseNumber: "3-500/2026", textHead: "Дело № 33-3-500/2026\nСудья" })).toEqual({
      type: "civil",
      caseNumber: "33-3-500/2026",
    });
    expect(p.classify({ caseNumber: "4-100/2025", textHead: "Дело № 2-4-100/2025" }).caseNumber).toBe("2-4-100/2025");
  });
  it("does not match a different number", () => {
    expect(p.classify({ caseNumber: "1-10/2026", title: "№ 2-1-11/2026" }).type).toBe("criminal");
  });
  it("category overrides", () => {
    expect(p.classify({ caseNumber: "1-45/2025", category: "Уголовное" }).type).toBe("criminal");
    expect(p.classify({ caseNumber: "2-45/2025", category: "Административное" }).type).toBe("administrative");
    expect(p.classify({ caseNumber: "1-45/2025", category: "Гражданские и административные" }).type).toBe("criminal");
    expect(p.classify({ caseNumber: "2-45/2025", category: "Гражданские и административные" }).type).toBe("civil");
  });
  it("by prefix", () => {
    expect(p.classify({ caseNumber: "5-123/2026" }).type).toBe("administrative");
    expect(p.classify({ caseNumber: "2а-100/2026" }).type).toBe("administrative");
    expect(p.classify({ caseNumber: "33а-100/2026" }).type).toBe("administrative");
    expect(p.classify({ caseNumber: "22-100/2026" }).type).toBe("criminal");
    expect(p.classify({ caseNumber: "1м-1/2026" }).type).toBe("criminal");
    expect(p.classify({ caseNumber: "33-1234/2023" }).type).toBe("civil");
    expect(p.classify({ caseNumber: "8Г-1234/2023" }).type).toBe("civil");
    expect(p.classify({ caseNumber: "33АП-594/2026" }).type).toBe("civil");
    expect(p.classify({ caseNumber: "02-0113/2025" }).type).toBe("civil");
    expect(p.classify({ caseNumber: "А40-12345/2023" }).type).toBe("civil");
  });
  it("allowed", () => {
    expect(p.allowed("civil/land")).toEqual(["civil"]);
    expect(p.allowed("criminal/x")).toBeNull();
  });
});

describe("ru case numbers", () => {
  const find = (s: string) => [...s.matchAll(new RegExp(manifest.caseNumber.patterns.map((x) => `(?:${x})`).join("|"), "g"))].map((m) => m[0]);
  const { normalize, recover, uniqueAcrossCourts } = manifest.caseNumber;

  it("finds numbers with a judicial-site or section index whole", () => {
    expect(find("Решение № 2-1-85/2026 ~ М-1/2026")).toEqual(["2-1-85/2026"]);
    expect(find("Дело № 33-3-3947/2026 (2-4-100/2025)")).toEqual(["33-3-3947/2026", "2-4-100/2025"]);
    expect(find("№2--50/2026, дело 33АП-1761/2026, А40-12345/2023, 02-0113/2025, 2а-1-7/2025")).toEqual([
      "2--50/2026", "33АП-1761/2026", "А40-12345/2023", "02-0113/2025", "2а-1-7/2025",
    ]);
  });

  it("does not cut a number out of a longer token", () => {
    expect(find("Ф05-1234/2023")).toEqual([]);
    expect(find("УИД 77RS0001-02-2023-001234-55")).toEqual([]);
    expect(find("112-85/2026")).toEqual([]);
  });

  it("normalizes every segment", () => {
    expect(normalize("02-1-0085/2026")).toBe("2-1-85/2026");
    expect(normalize("2а--1-7/2025")).toBe("2А-1-7/2025");
    expect(normalize("02-0113/2025")).toBe("2-113/2025");
    expect(normalize("a40-123/2023")).toBe("А40-123/2023");
  });

  it("recovers a truncated number from the title or the text and leaves a full one alone", () => {
    expect(recover!("1-85/2026", "Решение № 2-1-85/2026 ~ М-1/2026")).toBe("2-1-85/2026");
    expect(recover!("3-3947/2026", undefined, "Дело № 33-3-3947/2026")).toBe("33-3-3947/2026");
    expect(recover!("2-1-85/2026", "Решение № 2-1-85/2026")).toBe("2-1-85/2026");
    expect(recover!("1-85/2026", "Приговор № 1-85/2026")).toBe("1-85/2026");
  });

  it("only arbitration numbers are unique across courts", () => {
    expect(uniqueAcrossCourts!("А40-123/2023")).toBe(true);
    expect(uniqueAcrossCourts!("2-123/2023")).toBe(false);
  });
});
