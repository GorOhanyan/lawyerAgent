import { describe, expect, it } from "vitest";
import { citedClaims, reportToMarkdown, splitNarrative, structuredMarkdown } from "@/app/_lib/markdown";
import { OPINION_DISCLAIMER, type Report, type Scenario } from "@/core/types";

const scenario = (index: number, n: number): Scenario => ({
  title: `Сценарий ${index + 1}`,
  description: `Признаки сценария ${index + 1}`,
  n,
  outcomes: [{ label: "denied", share: 0.5, ci_low: 0.09, ci_high: 0.91, n: Math.floor(n / 2) }],
  factors: [{ factor: "proof", label: "Доказательства", n: 1, share: 1 / n, outcomes: [] }],
  examples: [{ case_id: crypto.randomUUID(), quote: `Дословная цитата ${index + 1}`, offset: 3, court: `Суд ${index + 1}`, case_number: `2-${index + 1}/2024` }],
  ...(n === 1 ? { rare: true, low_data: true } : n < 5 ? { low_data: true } : {}),
});

const report: Report = {
  query: "Что показывает практика?",
  jurisdiction: "ru",
  domain: "civil/land",
  scenarios: [scenario(0, 10), scenario(1, 8), scenario(2, 6), scenario(3, 4), scenario(4, 2), scenario(5, 1), scenario(6, 1)],
  uncovered_scenarios: [{ title: "Непокрытый сценарий", sources: [] }],
  limitations: { checked: 40, relevant: 32, period: { from: null, to: null }, regions: [], instances: [], missing_sources: [], low_data: ["Сценарий 6", "Сценарий 7"], notes: ["Проверочная оговорка сохранена"] },
  claims: [{ text: "Основной вывод", sources: [{ kind: "stat", path: "scenarios[0]" }] }, { text: "Дополнение", sources: [{ kind: "stat", path: "scenarios[1]" }] }],
};

describe("markdown helpers", () => {
  it("cuts the deterministic tail and still reads legacy claim ids", () => {
    const text = "Прямой ответ [2] и [1].\n\n## Источники\n\n- [1] Источник\n\n## Сценарии и доли исходов\n- x";
    expect(splitNarrative(text)).toBe("Прямой ответ [2] и [1].\n\n## Источники\n\n- [1] Источник");
    expect(citedClaims("Старый текст [C2] и [C1] ещё [C2] [C9]", report.claims)).toEqual([2, 1]);
  });

  it("renders five detailed scenarios, compact rare rows, three examples and limitations", () => {
    const md = structuredMarkdown(report, { denied: "Отказано" });
    expect(md).toContain("Отказано: 50% (5 из 10; 95% ДИ 9–91%)");
    expect(md).toContain("### 5. Сценарий 5");
    expect(md).not.toContain("### 6. Сценарий 6");
    expect(md).toContain("### Другие сценарии");
    expect(md.match(/Сценарий 6: n=1, редкая позиция/g)).toHaveLength(1);
    expect(md.match(/Сценарий 7: n=1, редкая позиция/g)).toHaveLength(1);
    expect(md.match(/^> «Дословная цитата/gm)).toHaveLength(3);
    expect(md).toContain("](/cases/");
    expect(md).toContain("## Чего в базе нет");
    expect(md).toContain("## Ограничения ответа");
    expect(md).toContain("<details><summary>Все оговорки (1)</summary>");
    expect(md).toContain("- Проверочная оговорка сохранена");
    expect(md).not.toMatch(/\[C\d+\]|\[\[/);
  });

  it("converts legacy claim ids to code-generated footnotes and keeps critic findings out", () => {
    const md = reportToMarkdown({ report, text: "Прямой ответ [C1].", status: "flagged" });
    expect(md).toContain("Прямой ответ [1].");
    expect(md).toContain("- [1] Основной вывод (расчёт: scenarios[0])");
    expect(md).not.toContain("[C1]");
    expect(md).not.toContain("⚠");
    expect(md).not.toContain("Дополнение (расчёт");
  });

  it("includes the separate opinion disclaimer in the fixture-ready answer", () => {
    const withOpinion: Report = {
      ...report,
      opinion: { text: "Осторожное мнение по нормам.", model: "test/model", provisions: [], disclaimer: OPINION_DISCLAIMER },
    };
    const md = reportToMarkdown({ report: withOpinion, text: "По базе чаще отказывают [C1].", status: "verified" });
    expect(md.split("\n\n")[2]).toBe("По базе чаще отказывают [1].");
    expect(md).toContain("## Правовое заключение (мнение модели)");
    expect(md).toContain(OPINION_DISCLAIMER);
  });
});
