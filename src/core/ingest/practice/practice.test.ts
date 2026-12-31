import { describe, expect, it } from "vitest";
import { chunkText, contentHash, normalizeText, parseDocument, ScanDocumentError } from "./index";
import { makeDocx, makePdf, makeRtf } from "./testing";

const enc = (s: string) => new TextEncoder().encode(s);
const LINES = ["РЕШЕНИЕ", "Именем Российской Федерации", "Дело № 2-1234/2023"];

describe("parseDocument", () => {
  it("txt: utf-8 and windows-1251", async () => {
    expect(await parseDocument({ bytes: enc("Привет\r\n\r\n\r\nмир  "), format: "txt" })).toBe("Привет\n\nмир");
    const cp1251 = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // «Привет»
    expect(await parseDocument({ bytes: cp1251, format: "txt" })).toBe("Привет");
  });

  it("html: block structure, drops scripts, honours charset", async () => {
    const html = `<html><head><title>x</title><style>p{}</style></head><body><script>alert(1)</script>
      <h1>РЕШЕНИЕ</h1><p>Первый&nbsp;абзац<br>вторая строка</p><table><tr><td>Истец</td><td>Иванов</td></tr></table></body></html>`;
    const text = await parseDocument({ bytes: enc(html), format: "html" });
    expect(text).toBe("РЕШЕНИЕ\n\nПервый абзац\nвторая строка\n\nИстец Иванов");
  });

  it("docx", async () => {
    expect(await parseDocument({ bytes: makeDocx(LINES), format: "docx" })).toBe(LINES.join("\n\n"));
  });

  it("rtf", async () => {
    const text = await parseDocument({ bytes: makeRtf(LINES), format: "rtf" });
    expect(text.split(/\n+/)).toEqual(LINES);
  });

  it("rtf: cp1251 hex escapes (typical К+ export)", async () => {
    const rtf = "{\\rtf1\\ansi\\ansicpg1251\\deff0{\\fonttbl{\\f0\\fcharset204 Times;}}\\pard \\'d0\\'e5\\'f8\\'e5\\'ed\\'e8\\'e5\\par}";
    expect(await parseDocument({ bytes: enc(rtf), format: "rtf" })).toBe("Решение");
  });

  it("pdf", async () => {
    const text = await parseDocument({ bytes: makePdf(["DECISION No 2-1234/2023", "Second line"]), format: "pdf" });
    expect(text).toContain("DECISION No 2-1234/2023");
    expect(text).toContain("Second line");
  });

  it("pdf without text layer is a clear error (no OCR)", async () => {
    await expect(parseDocument({ bytes: makePdf([]), format: "pdf" })).rejects.toBeInstanceOf(ScanDocumentError);
    await expect(parseDocument({ bytes: makePdf([]), format: "pdf" })).rejects.toThrow(/OCR/);
  });

  it("output is normalized and stable", async () => {
    const a = await parseDocument({ bytes: enc("а  б​\n\n\n\nв"), format: "txt" });
    expect(a).toBe("а б\n\nв");
    expect(normalizeText(a)).toBe(a);
  });
});

describe("contentHash", () => {
  it("is insensitive to whitespace, line breaks, case and ё", () => {
    const a = contentHash("Суд  установил,\nчто Ёлкин\n\nправ.");
    expect(contentHash("суд установил, что елкин прав.  ")).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
  it("differs for different text", () => {
    expect(contentHash("отказать")).not.toBe(contentHash("удовлетворить"));
  });
});

describe("chunkText", () => {
  const para = (i: number) => `Абзац ${i}. ` + "Слово ".repeat(40).trim() + ".";
  const text = Array.from({ length: 30 }, (_, i) => para(i)).join("\n\n");

  it("spans are exact, deterministic and cover the text without gaps", () => {
    const a = chunkText(text, { maxChars: 500, overlap: 80 });
    expect(chunkText(text, { maxChars: 500, overlap: 80 })).toEqual(a);
    expect(a.length).toBeGreaterThan(5);
    a.forEach((c, i) => {
      expect(c.ord).toBe(i);
      expect(text.slice(c.startOffset, c.endOffset)).toBe(c.text);
      expect(c.text.length).toBeLessThanOrEqual(500);
      if (i > 0) {
        expect(c.startOffset).toBeLessThanOrEqual(a[i - 1]!.endOffset); // no hole
        expect(c.startOffset).toBeGreaterThan(a[i - 1]!.startOffset); // progress
      }
    });
    expect(a[0]!.startOffset).toBe(0);
    expect(a.at(-1)!.endOffset).toBe(text.length);
  });

  it("handles short, empty and unbreakable text", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("коротко")).toEqual([{ ord: 0, startOffset: 0, endOffset: 7, text: "коротко" }]);
    const blob = "x".repeat(1000);
    const spans = chunkText(blob, { maxChars: 300, overlap: 50 });
    expect(spans.at(-1)!.endOffset).toBe(1000);
    spans.forEach((c) => expect(blob.slice(c.startOffset, c.endOffset)).toBe(c.text));
  });
});
