import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseActText } from "./parse-act";
import { readExportLines, rtfFallbackLines } from "./readers";
import { plenumLines, syntheticActLines, toDocx, toHtml, toRtf, toTxt } from "./testing";

const lines = syntheticActLines({ editedAt: "30.12.2019", item2: "вид разрешенного использования не соответствует документам;", chrome: true });

describe("parseActText", () => {
  const parsed = parseActText(lines, { flavor: "consultant" });
  const byPath = new Map(parsed.revisions.map((r) => [r.path, r]));

  it("extracts act metadata and the edition date", () => {
    expect(parsed.act).toMatchObject({
      externalId: "218-ФЗ@2015-07-13", kind: "law", number: "218-ФЗ", adoptedAt: "2015-07-13", title: "О тестовой регистрации объектов",
    });
    expect(parsed.editionDate).toBe("2019-12-30");
  });

  it("splits articles, parts and items with citation labels", () => {
    expect([...byPath.keys()]).toEqual([
      "art:25", "art:26", "art:26/part:1", "art:26/part:1/item:1", "art:26/part:1/item:2", "art:26/part:2", "art:27",
    ]);
    expect(byPath.get("art:26/part:1/item:2")).toMatchObject({
      label: "п. 2 ч. 1 ст. 26",
      text: "вид разрешенного использования не соответствует документам;",
      validFrom: "2019-12-30",
    });
    expect(byPath.get("art:26")?.heading).toBe("Основания для приостановления");
    expect(byPath.get("art:26/part:1")?.text).toContain("2) вид разрешенного");
  });

  it("keeps a hyphenated article number whole, apart from the article it was inserted after", () => {
    const { revisions } = parseActText([
      "Закон от 5 мая 2001 года N 7-ФЗ «Т»",
      "Статья 123.16. Основная", "Текст основной статьи.",
      "Статья 123.16-1. Добавленная", "1. Текст добавленной статьи.",
      "Статьи 10-12 настоящего Закона не применяются.",
      "Статья 123.16\u20112. С неразрывным дефисом", "Третий.",
    ]);
    expect(revisions.map((r) => [r.path, r.label, r.heading])).toEqual([
      ["art:123.16", "ст. 123.16", "Основная"],
      ["art:123.16-1", "ст. 123.16-1", "Добавленная"],
      ["art:123.16-1/part:1", "ч. 1 ст. 123.16-1", undefined],
      ["art:123.16-2", "ст. 123.16-2", "С неразрывным дефисом"],
    ]);
    expect(revisions[0]!.text).toBe("Текст основной статьи.");
    expect(revisions[1]!.text).toContain("Статьи 10-12"); // a range is not an article
  });

  it("strips editorial notes and export chrome, skips chapters", () => {
    expect(byPath.get("art:25")?.text).toBe("Регистрация проводится на основании заявления.");
    expect(byPath.get("art:26/part:1/item:2")?.text).not.toContain("в ред.");
    expect(byPath.get("art:27")?.text).not.toContain("Глава");
    expect(parsed.revisions.some((r) => r.text.includes("consultant.ru"))).toBe(false);
  });

  it("keeps paragraphs that merely start with a word like «Раздел» or «Глава»", () => {
    const paragraphs = [
      "Раздел земельного участка осуществляется по решению собственника.",
      "Глава крестьянского хозяйства действует без доверенности.",
      "Часть первая настоящей статьи не применяется к служебным помещениям.",
      "Часть вторая Гражданского кодекса применяется к договорам, заключённым после её введения.",
      "Глава 26 настоящего Кодекса применяется субсидиарно.",
      "Глава 26 Кодекса применяется субсидиарно;",
    ];
    const { revisions } = parseActText(["Закон от 5 мая 2001 года N 7-ФЗ «Т»", "Статья 1. А", ...paragraphs, "Статья 2. Б", "Т."]);
    expect(revisions.find((r) => r.path === "art:1")?.text).toBe(paragraphs.join("\n"));
  });

  it.each([
    "Глава 5. Право собственности", "ГЛАВА 5. ПРАВО СОБСТВЕННОСТИ", "Глава 9.1. Решения собраний", "Глава 5", "Глава 5 Право собственности",
    "Раздел II. Право собственности", "РАЗДЕЛ VII.1", "Раздел первый. Основные положения", "Подраздел 1. Общие положения",
    "Часть вторая", "ЧАСТЬ ВТОРАЯ. ОСОБЕННАЯ", "§ 2. Купля-продажа",
  ])("a heading ends the article: %s", (heading) => {
    const { revisions } = parseActText(["Закон от 5 мая 2001 года N 7-ФЗ «Т»", "Статья 1. А", "Текст.", heading, "НАЗВАНИЕ", "Статья 2. Б", "Т."]);
    expect(revisions.map((r) => [r.path, r.text])).toEqual([["art:1", "Текст."], ["art:2", "Т."]]);
  });

  it("reads the edition date after any form of «вступивший в силу»", () => {
    for (const form of ["вступившими", "вступивший", "вступившей", "вступ."]) {
      const l = [`Федеральный закон от 01.01.2000 N 1-ФЗ (ред. от 01.02.2020) «Т» (с изм., ${form} в силу с 01.03.2020)`, "Статья 1. А", "Т."];
      expect(parseActText(l).editionDate).toBe("2020-03-01");
    }
  });

  it("prefers 'вступ. в силу с' and file-name date over 'ред. от'", () => {
    const l = ["Федеральный закон от 01.01.2000 N 1-ФЗ (ред. от 01.02.2020) «Т» (с изм. и доп., вступ. в силу с 01.03.2020)", "Статья 1. А", "Текст."];
    expect(parseActText(l).editionDate).toBe("2020-03-01");
    expect(parseActText(l, { fileName: "x@2021-05-05.rtf" }).editionDate).toBe("2021-05-05");
  });

  it("falls back to adoption date, errors with no date at all", () => {
    expect(parseActText(["Закон от 5 мая 2001 года N 7-ФЗ «Т»", "Статья 1. А", "Т."]).editionDate).toBe("2001-05-05");
    expect(() => parseActText(["Какой-то текст", "Статья 1. А", "Т."])).toThrow(/edition date/);
  });

  it("parses plenum resolutions as numbered points", () => {
    const p = parseActText(plenumLines());
    expect(p.act.kind).toBe("plenum");
    expect(p.revisions.map((r) => [r.path, r.label])).toEqual([["item:1", "п. 1"], ["item:2", "п. 2"]]);
    expect(p.revisions[0]?.text).toContain("а) первое правило");
  });
});

describe("readers: RTF / DOCX / HTML / TXT give the same structure", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "t1-readers-"));
    await writeFile(join(dir, "a.rtf"), toRtf(lines), "latin1");
    await writeFile(join(dir, "a.docx"), toDocx(lines));
    await writeFile(join(dir, "a.html"), toHtml(lines));
    await writeFile(join(dir, "a.txt"), toTxt(lines));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const expected = parseActText(lines, { flavor: "consultant" });
  for (const ext of ["rtf", "docx", "html", "txt"]) {
    it(`.${ext}`, async () => {
      const got = parseActText(await readExportLines(join(dir, `a.${ext}`)), { flavor: "consultant" });
      expect(got.act.externalId).toBe(expected.act.externalId);
      expect(got.revisions.map((r) => [r.path, r.text])).toEqual(expected.revisions.map((r) => [r.path, r.text]));
    });
  }

  it("windows-1251 HTML and the tolerant RTF fallback", async () => {
    const html = Buffer.from(toHtml(["Статья 1. Ёж"], "windows-1251").replace(/[А-Яа-яЁё]/g, (c) => `&#${c.charCodeAt(0)};`));
    await writeFile(join(dir, "w.html"), html);
    expect(await readExportLines(join(dir, "w.html"))).toContain("Статья 1. Ёж");
    expect(rtfFallbackLines(toRtf(lines)).map((l) => l.trim())).toContain("Статья 26. Основания для приостановления");
  });
});
