import { describe, expect, it } from "vitest";
import { caseNumber } from "./case-number";

const found = (s: string) => [...s.matchAll(new RegExp(caseNumber.patterns.map((p) => `(?:${p})`).join("|"), "g"))].map((m) => m[0]);

describe("caseNumber", () => {
  it.each(["2-109-34/2025", "2-116-1781/2023", "2-421-0802/2023", "02-109-1/2025", "2-34-109/2025", "2-1-85/2026", "33АП-1234/2026", "А40-12345/2023"])(
    "%s",
    (n) => expect(found(`Дело № ${n} по иску`)).toEqual([n]),
  );

  it("normalizes and recovers a number with a three-digit section", () => {
    expect(caseNumber.normalize("02-109-034/2025")).toBe("2-109-34/2025");
    expect(caseNumber.recover!("34/2025", "дело № 2-109-34/2025")).toBe("2-109-34/2025");
  });

  it.each(["12345-6/2025", "1000-2-34/2025", "2-1000-34/2025", "А75-200-2/2024", "54RS0010-01-2025-005548-522-5231/2025"])(
    "a part of a longer number is not a number: %s",
    (n) => expect(found(n)).toEqual([]),
  );
});
