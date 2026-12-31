import { describe, expect, it } from "vitest";
import { locateQuote, verifyQuote } from "./quotes";

const text = "Суд установил, что граница участка не согласована.\nИстец пропустил срок исковой давности. Суд установил, что граница участка не согласована.";

describe("verifyQuote", () => {
  it("is slice equality", () => {
    const q = "пропустил срок исковой давности";
    const i = text.indexOf(q);
    expect(verifyQuote(text, q, i)).toBe(true);
    expect(verifyQuote(text, q, i, i + q.length)).toBe(true);
    expect(verifyQuote(text, q, i + 1)).toBe(false);
    expect(verifyQuote(text, q, i, i + q.length - 1)).toBe(false);
    expect(verifyQuote(text, "", 0)).toBe(false);
  });
});

describe("locateQuote", () => {
  it("accepts a verbatim quote with exact offsets", () => {
    const q = "Истец пропустил срок исковой давности";
    const r = locateQuote(text, q)!;
    expect(r).toEqual({ quote: q, start: text.indexOf(q), end: text.indexOf(q) + q.length });
    expect(text.slice(r.start, r.end)).toBe(q);
  });

  it("rejects an invented or altered quote", () => {
    expect(locateQuote(text, "Суд отказал в иске в связи с пропуском срока")).toBeNull();
    expect(locateQuote(text, "истец пропустил срок исковой давности")).toBeNull(); // case differs
  });

  it("rejects quotes too short to be evidence", () => {
    expect(locateQuote(text, "Суд")).toBeNull();
  });

  it("tolerates whitespace re-wrapping and returns the real slice", () => {
    const r = locateQuote(text, "не согласована. Истец   пропустил\nсрок")!;
    expect(r.quote).toBe("не согласована.\nИстец пропустил срок");
    expect(text.slice(r.start, r.end)).toBe(r.quote);
  });

  it("picks the occurrence nearest to the hint", () => {
    const q = "Суд установил, что граница участка не согласована.";
    const second = text.lastIndexOf(q);
    expect(locateQuote(text, q)!.start).toBe(0);
    expect(locateQuote(text, q, second - 3)!.start).toBe(second);
  });
});

describe("quotes at the very end of the text (EOF)", () => {
  const body = "Суд установил обстоятельства дела.\nРЕШИЛ: в удовлетворении иска отказать";
  const tail = "в удовлетворении иска отказать";

  it("a quote that ends exactly at text.length is located and verified", () => {
    const r = locateQuote(body, tail)!;
    expect(r.end).toBe(body.length);
    expect(r.quote).toBe(tail);
    expect(verifyQuote(body, tail, r.start)).toBe(true);
    expect(verifyQuote(body, tail, r.start, body.length)).toBe(true);
  });

  it("a quote that starts at offset 0 and covers the whole text is accepted", () => {
    expect(locateQuote(body, body)).toEqual({ quote: body, start: 0, end: body.length });
    expect(verifyQuote(body, body, 0)).toBe(true);
  });

  it("a quote running past the end is rejected, not truncated into a match", () => {
    expect(verifyQuote(body, `${tail} полностью`, body.length - tail.length)).toBe(false);
    expect(locateQuote(body, `${tail} полностью`)).toBeNull();
    expect(verifyQuote(body, tail, body.length - tail.length + 1)).toBe(false);
    expect(verifyQuote(body, tail, body.length)).toBe(false); // empty slice at EOF
  });

  it("a model-added trailing period/whitespace does not shift offsets: the real slice is returned", () => {
    const r = locateQuote(body, `${tail}  `)!; // trailing whitespace is trimmed
    expect(r.end).toBe(body.length);
    expect(body.slice(r.start, r.end)).toBe(r.quote);
    expect(locateQuote(body, `${tail}.`)).toBeNull(); // punctuation that is not in the text
  });

  it("whitespace re-wrap right before EOF resolves to the exact tail slice", () => {
    const wrapped = "РЕШИЛ: в удовлетворении\nиска отказать";
    const r = locateQuote(body, wrapped)!;
    expect(r.end).toBe(body.length);
    expect(r.quote).toBe("РЕШИЛ: в удовлетворении иска отказать");
  });
});
