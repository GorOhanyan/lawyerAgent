import { describe, expect, it } from "vitest";
import { articleRevisions } from "./parse-act";
import { pravoHtmlToLines } from "./pravo-html";

const textOfArticle1 = (...tail: string[]) => {
  const html = ["Первый абзац.", ...tail].map((t) => `<p>${t}</p>`).join("");
  const lines = pravoHtmlToLines(`<body><p class="H">Статья 1. Предмет</p>${html}</body>`);
  return articleRevisions(lines, "2020-01-01", "test").find((r) => r.path === "art:1")?.text;
};

describe("pravoHtmlToLines: appendices", () => {
  it.each(["Приложение", "Приложение 1", "ПРИЛОЖЕНИЕ № 2", "Приложение к Федеральному закону", "Приложение N 1 к Закону"])(
    "%s is not a part of the last article",
    (heading) => expect(textOfArticle1(heading, "Перечень документов.")).toBe("Первый абзац."),
  );

  it("a paragraph about an appendix stays in the article", () => {
    const p = "Приложение к договору является его неотъемлемой частью.";
    expect(textOfArticle1(p, "Последний абзац.")).toBe(`Первый абзац.\n${p}\nПоследний абзац.`);
  });
});

describe("pravoHtmlToLines: notes under a heading", () => {
  const textUnder = (note: string) => {
    const html = `<body><p class="H">Статья 12. Порядок</p><p class="H">${note}</p><p>1. Потерпевший вправе требовать.</p></body>`;
    return articleRevisions(pravoHtmlToLines(html), "2020-01-01", "test").find((r) => r.path === "art:12")?.text;
  };

  it("an article with an amended name keeps its text", () => {
    expect(textUnder("(Наименование в редакции Федерального закона от 28.03.2017 № 49-ФЗ)")).toBe("1. Потерпевший вправе требовать.");
  });

  it("a real sub-heading still ends the article", () => {
    expect(textUnder("1. Общие положения")).toBe("Порядок");
  });
});

describe("pravoHtmlToLines: an article without a name", () => {
  it("the paragraph next to the number is the text, not the heading", () => {
    const html = `<body><p class="H">Статья 9. Имя</p><p>Текст.</p>
      <p><span class="W4">Статья 10.</span> До разграничения собственности на землю действует прежний порядок.</p>
      <p>Второй абзац.</p></body>`;
    const revisions = articleRevisions(pravoHtmlToLines(html), "2020-01-01", "test");
    expect(revisions.find((r) => r.path === "art:10")).toMatchObject({
      heading: undefined,
      text: "До разграничения собственности на землю действует прежний порядок.\nВторой абзац.",
    });
  });
});

describe("pravoHtmlToLines: hyphenated article numbers", () => {
  it("a superscript index with a hyphen stays a part of the number", () => {
    const html = `<body><p class="H">Статья 341<span class="W9">1</span>. Общие положения</p><p>Первый.</p>
      <p class="H">Статья 341<span class="W9">1-1</span>. Организации</p><p>Второй.</p>
      <p><span class="W4">Статья 341<span class="W9">1-2</span>.</span> Третий.</p></body>`;
    const revisions = articleRevisions(pravoHtmlToLines(html), "2020-01-01", "test");
    expect(revisions.map((r) => [r.path, r.text])).toEqual([
      ["art:341.1", "Первый."],
      ["art:341.1-1", "Второй."],
      ["art:341.1-2", "Третий."],
    ]);
  });
});
