import { describe, expect, it } from "vitest";
import { garantProfile, stripBoilerplate } from "./export-format";
import { domainForKad } from "./kad-domains";
import { parseRobots } from "./robots";
import { nonCivilReason } from "./sudact-filter";

describe("word boundaries around Cyrillic", () => {
  const meta = { category: "> о взыскании ущерба", title: "Решение № 2-1/2026" };

  it("sudact-filter reads the head of a text with an unknown category", () => {
    expect(nonCivilReason(meta, "признан виновным по ст. 158 УК РФ")).toBe("criminal");
    expect(nonCivilReason(meta, "обвиняемый в совершении кражи")).toBe("criminal");
    expect(nonCivilReason(meta, "постановление по ст. 12.8 КоАП РФ")).toBe("koap");
    expect(nonCivilReason(meta, "подано административное исковое заявление")).toBe("kas");
    expect(nonCivilReason(meta, "в порядке КАС РФ")).toBe("kas");
    expect(nonCivilReason(meta, "предусмотрено Кодексом административного судопроизводства")).toBe("kas");
    expect(nonCivilReason(meta, "договор с ПАУК РФ")).toBeUndefined();
  });

  it("kad-domains finds «ТСЖ» as a word", () => {
    expect(domainForKad({ title: "Иск ТСЖ «Дом» о взыскании взносов" })).toBe("civil/housing");
    expect(domainForKad({ title: "Иск об АТСЖД" })).toBeNull();
  });

  it("the Garant save stamp is removed, body lines that start with «сохранен» stay", () => {
    const text = ["Документ сохранен 01.02.2024", "сохранён: 1 февраля 2024", "сохранен за ответчиком.", "Документ сохраненный истцом"].join("\n");
    expect(stripBoilerplate(text, garantProfile)).toBe("сохранен за ответчиком.\nДокумент сохраненный истцом");
  });
});

describe("robots.txt", () => {
  it("a rule written in Cyrillic applies to the percent-encoded path of the request", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /поиск");
    const url = new URL("https://example.test/поиск/дела?q=1");
    expect(rules.isAllowed(url.pathname + url.search)).toBe(false);
    expect(rules.isAllowed("/regular/doc/1/")).toBe(true);
  });
});
