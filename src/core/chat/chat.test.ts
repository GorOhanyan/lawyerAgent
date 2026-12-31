import { describe, expect, it, vi } from "vitest";
import { createTestClient, MockProvider, testModels } from "@/core/llm/testing";
import { bestWindow, pickLines, relevantByWords, relevantGroups, type Evidence } from "./context";
import { runChat } from "./run";
import { checkNorms, ensureExampleQuotes, fixMixedScripts, pickSentence } from "./postprocess";
import { findQuote, normalize, stripMarkers, verifyAnswer } from "./quotes";
import type { CaseFragment, ChatEvent, NormFragment } from "./types";

const TEXT_A =
  "Суд установил, что   фактическое землепользование существует более пятнадцати лет.\nГраницы участка закреплены «забором» и природными объектами. Площадь увеличилась на 263 кв.м. — это не превышает предельный размер.";
const TEXT_B = "Иск удовлетворить частично. Взыскать неустойку в размере 5000 рублей.";

const cases: CaseFragment[] = [
  { n: 1, decisionId: "11111111-1111-1111-1111-111111111111", court: "Рязанский районный суд", caseNumber: "2-100/2026", date: "2026-05-17", instance: "first", start: 0, end: TEXT_A.length, text: TEXT_A },
  { n: 2, decisionId: "22222222-2222-2222-2222-222222222222", court: "Омский областной суд", caseNumber: "33-200/2026", date: "2026-04-22", instance: "appeal", start: 0, end: TEXT_B.length, text: TEXT_B },
];
const norms: NormFragment[] = [{ n: 1, provisionId: "p1", act: "ЗК РФ", label: "ст. 11.9", heading: "Требования к участкам", text: "..." }];
const decisionTexts = new Map([
  [cases[0]!.decisionId, TEXT_A],
  [cases[1]!.decisionId, TEXT_B],
]);

const verify = (text: string) => verifyAnswer({ text, cases, norms, decisionTexts });

describe("quote check", () => {
  it("normalizes whitespace, quotes, dashes and yo", () => {
    expect(normalize("a  \n b «c» — ё").text).toBe('a b "c" - е');
  });

  it("finds a quote across whitespace/quote differences and maps it to original offsets", () => {
    const doc = normalize(TEXT_A);
    const q = "фактическое землепользование существует более пятнадцати лет";
    const m = findQuote(q, doc, TEXT_A)!;
    expect(TEXT_A.slice(m.start, m.start + m.length)).toBe(q);
    const spaced = findQuote("Суд установил, что фактическое землепользование", doc, TEXT_A)!;
    expect(TEXT_A.slice(spaced.start, spaced.start + spaced.length)).toBe("Суд установил, что   фактическое землепользование");
  });

  it("supports ellipsis between ordered parts, rejects wrong order", () => {
    const doc = normalize(TEXT_A);
    expect(findQuote("Границы участка закреплены … природными объектами", doc, TEXT_A)).not.toBeNull();
    expect(findQuote("природными объектами … Границы участка", doc, TEXT_A)).toBeNull();
  });

  it("keeps a verbatim quote and links it to its exact range", () => {
    const r = verify("## Примеры решений\n- [C1] — суд: «фактическое землепользование существует более пятнадцати лет».");
    expect(r.quotes).toEqual({ verified: 1, rejected: 0 });
    expect(r.text).toContain("«фактическое землепользование существует более пятнадцати лет»");
    expect(r.text).toContain("**Рязанский районный суд, дело № 2-100/2026 от 17.05.2026**");
    const m = /\[1\]\(\/cases\/1{8}-1111-1111-1111-1{12}\?o=(\d+)&l=(\d+)#quote\)/.exec(r.text);
    expect(m).not.toBeNull();
    const [o, l] = [Number(m![1]), Number(m![2])];
    expect(TEXT_A.slice(o, o + l)).toBe("фактическое землепользование существует более пятнадцати лет");
  });

  it("a fabricated quote does not reach the answer as a quote", () => {
    const fake = "суд указал, что превышение площади на десять процентов недопустимо ни при каких обстоятельствах";
    const r = verify(`Суть. Суды считают так [C1].\n\n- [C1] — «${fake}».`);
    expect(r.quotes.rejected).toBe(1);
    expect(r.quotes.verified).toBe(0);
    expect(r.text).not.toContain(fake);
    expect(r.text).not.toContain("«");
  });

  it("a short unverified quotation loses its quote marks but stays as text", () => {
    const r = verify("Суды говорят о «барьере» в процентах [C1].");
    expect(r.text).toContain("барьере");
    expect(r.text).not.toContain("«барьере»");
    expect(r.quotes.rejected).toBe(1);
  });

  it("rejects a real quote attributed to another decision", () => {
    const r = verify("- [C2] — «фактическое землепользование существует более пятнадцати лет».");
    expect(r.quotes).toEqual({ verified: 0, rejected: 1 });
    expect(r.text).not.toContain("землепользование существует");
  });

  it("takes the marker that follows the quote", () => {
    const r = verify("Суд отметил: «Взыскать неустойку в размере 5000 рублей» [C2].");
    expect(r.quotes.verified).toBe(1);
    expect(r.text).toContain("/cases/22222222-2222-2222-2222-222222222222?o=");
  });

  it("leaves no service markers: [C#], [N#], [[…]], unknown numbers", () => {
    const r = verify("Да [C1; C2]. Норма [N1] и [N7]. [[C2]] и [C9].\n\n- [C2] — решение.");
    expect(r.text).not.toMatch(/\[C\d|\[N\d|\[\[|\]\]/);
    expect(r.text).toContain("**ст. 11.9 ЗК РФ**");
    expect(r.text).toContain("**Омский областной суд, дело № 33-200/2026 от 22.04.2026**");
    expect(r.decisionIds).toEqual([cases[0]!.decisionId, cases[1]!.decisionId]);
    expect(r.citedCases).toEqual(new Set([1, 2]));
  });

  it("requisites come from the database, not from the model text", () => {
    const r = verify("- [C1] — Московский суд, дело № 99-1/2020 от 01.01.2020.");
    expect(r.text).toContain("Рязанский районный суд, дело № 2-100/2026 от 17.05.2026");
  });

  it("does not repeat the article label the model wrote after a norm marker", () => {
    const r = verify("## Нормы\n- [N1] — ст. 11.9 ЗК РФ: предельные размеры участков.");
    expect(r.text).toBe("## Нормы\n- **ст. 11.9 ЗК РФ** — предельные размеры участков.");
  });

  it("footnotes: one number per case, repeats in a sentence collapse, at most 3 per sentence", () => {
    const r = verify("Так решают [C1], [C1]. Иначе [C2] и снова [C1]; ещё раз [C1]. Много [C1][C2][C1].");
    expect(r.text.match(/\[1\]\(/g)).toHaveLength(3); // sentence 1, sentence 2 (once), sentence 3
    expect(r.text.match(/\[2\]\(/g)).toHaveLength(2);
    expect(r.text).not.toMatch(/№ 2-100/);
    expect(r.decisionIds).toEqual([cases[0]!.decisionId, cases[1]!.decisionId]);
    const many = verify("Раз [C1] два [C2] три [C1] четыре [C2].");
    expect(many.text.match(/\]\(\/cases\//g)).toHaveLength(2);
  });

  it("numbers decisions by first appearance, not by fragment", () => {
    const two = [...cases, { ...cases[0]!, n: 3, start: 10, end: 50, text: TEXT_A.slice(10, 50) }];
    const r = verifyAnswer({ text: "Сначала [C2], затем [C3] и [C1].", cases: two, norms, decisionTexts });
    expect(r.decisionIds).toEqual([cases[1]!.decisionId, cases[0]!.decisionId]);
    expect(r.text.match(/\[(\d)\]\(\/cases\/(\d)/g)!.map((x) => x.slice(1, 2) + x.slice(-1))).toEqual(["12", "21"]);
  });

  it("hides markers while streaming", () => {
    expect(stripMarkers("Так решают [C3; C4] суды [N1].")).toBe("Так решают суды.");
  });
});

describe("evidence helpers", () => {
  it("bestWindow picks the densest region and returns its offset", () => {
    const text = "а".repeat(2000) + " граница участка площадь уточнение " + "б".repeat(2000);
    const w = bestWindow(text, "уточнение границы площадь участка", 600);
    expect(w.text.length).toBeLessThanOrEqual(600);
    expect(text.slice(w.start, w.start + w.text.length)).toBe(w.text);
    expect(w.text).toContain("уточнение");
  });

  it("pickLines keeps the heading and the matching paragraphs in order", () => {
    const text = ["Статья 22", "шум шум шум ".repeat(80), "площадь участка при уточнении границ", "ещё шум ".repeat(80)].join("\n");
    const picked = pickLines(text, "уточнение границ площадь", 200);
    expect(picked.startsWith("Статья 22")).toBe(true);
    expect(picked).toContain("площадь участка при уточнении границ");
  });

  it("relevantGroups drops decisions without a close vector hit", () => {
    const g = (id: string, dist: number | null) => ({
      decisionId: id,
      score: 1,
      passages: [{ decisionId: id, chunkId: id, startOffset: 0, endOffset: 1, text: "x", score: 1, via: ["fts"], dist }],
    });
    expect(relevantGroups([g("a", 0.2), g("b", 0.7), g("c", null)]).map((x) => x.decisionId)).toEqual(["a"]);
  });

  it("relevantByWords keeps passages with at least half of the query terms when there are no vectors", () => {
    const g = (id: string, text: string) => ({
      decisionId: id,
      score: 1,
      passages: [{ decisionId: id, chunkId: id, startOffset: 0, endOffset: text.length, text, score: 1, via: ["fts"], dist: null }],
    });
    const found = [g("on-topic", "Граница земельного участка уточнена."), g("off-topic", "Суд взыскал алименты на содержание участка ребёнка.")];
    expect(relevantByWords(found, "граница земельного участка межевание").map((x) => x.decisionId)).toEqual(["on-topic"]);
  });
});

const registry = {
  listDomains: () => [{ slug: "civil/land", name: "Земельные споры", jurisdictions: ["ru"] }],
  domain: () => {
    throw new Error("unused");
  },
} as never;

const evidence = (withCases: boolean): Evidence => ({
  cases: withCases ? cases : [],
  norms,
  decisions: withCases ? 2 : 0,
  decisionTexts: withCases ? decisionTexts : new Map(),
  normTexts: new Map([["p1", "ст. 11.9 текст"]]),
});

async function run(opts: { answer: string; withCases?: boolean; history?: { role: "user" | "assistant"; content: string }[]; domain?: string }) {
  const provider = new MockProvider({
    [testModels.decision]: { domain: "civil/land", search_query: "границы участка площадь", norms: [] },
    [testModels.synth]: opts.answer,
  });
  const { llm, logger } = createTestClient(provider);
  const events: ChatEvent[] = [];
  const gathered: string[] = [];
  await runChat(
    { question: "Можно ли увеличить площадь?", jurisdiction: "ru", domain: opts.domain, history: opts.history },
    (e) => events.push(e),
    {
      llm,
      registry,
      acts: ["ЗК РФ"],
      gather: async (q, _j, d) => {
        gathered.push(`${d}:${q}`);
        return evidence(opts.withCases ?? true);
      },
    },
  );
  return { events, provider, logger, gathered };
}

describe("runChat", () => {
  it("streams stages -> deltas -> final; one strong call + one cheap call, both logged with cost", async () => {
    const answer = "## Суть\nМожно [C1].\n\n## Примеры решений\n- [C1] — суд: «граница может отличаться от кадастровой на пять метров без согласования» и «природными объектами».";
    const { events, provider, logger, gathered } = await run({ answer });
    const types = events.map((e) => (e.type === "stage" ? `stage:${e.stage}` : e.type));
    expect(types.indexOf("stage:plan")).toBe(0);
    expect(types.indexOf("domain")).toBeLessThan(types.indexOf("stage:search"));
    expect(types.indexOf("stage:write")).toBeLessThan(types.indexOf("delta"));
    expect(types.lastIndexOf("delta")).toBeLessThan(types.indexOf("final"));
    expect(types[types.length - 1]).toBe("final");
    expect(events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text).join("")).toBe(answer);
    expect(gathered).toEqual(["civil/land:границы участка площадь"]);

    const strong = provider.requests.filter((r) => r.model === testModels.synth);
    const cheap = provider.requests.filter((r) => r.model === testModels.decision);
    expect(strong).toHaveLength(1);
    expect(cheap).toHaveLength(1);
    expect(logger.records.map((r) => r.purpose).sort()).toEqual(["chat.answer", "chat.plan"]);
    expect(logger.totalCost()).toBeGreaterThan(0);

    const fin = events.find((e) => e.type === "final");
    if (fin?.type !== "final") throw new Error("no final");
    expect(fin.found).toBe(2);
    expect(fin.quotes).toEqual({ verified: 1, rejected: 1 });
    expect(fin.text).not.toContain("граница может отличаться");
    expect(fin.text).not.toMatch(/\[C\d|\[\[/);
    expect(fin.sources.filter((s) => s.kind === "case")).toHaveLength(2);
    expect(fin.sources.find((s) => s.id === cases[0]!.decisionId)?.cited).toBe(true);
    expect(fin.sources.find((s) => s.id === cases[1]!.decisionId)?.cited).toBe(false);
  });

  it("a given domain skips detection but keeps the query rewrite", async () => {
    const { events, provider } = await run({ answer: "## Суть\nДа.", domain: "civil/land" });
    expect(events.find((e) => e.type === "domain")).toMatchObject({ domain: "civil/land", auto: false });
    expect(provider.requests.filter((r) => r.model === testModels.decision)).toHaveLength(1);
  });

  it("follow-up: the history reaches both the planner and the answer", async () => {
    const history = [
      { role: "user" as const, content: "Первый вопрос про межевание" },
      { role: "assistant" as const, content: "Первый ответ про смежников" },
    ];
    const { provider } = await run({ answer: "## Суть\nДа.", history });
    const planPrompt = JSON.stringify(provider.requests.find((r) => r.model === testModels.decision)!.messages);
    expect(planPrompt).toContain("Первый вопрос про межевание");
    const msgs = provider.requests.find((r) => r.model === testModels.synth)!.messages;
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(msgs[1]!.content).toBe("Первый вопрос про межевание");
    expect(msgs[3]!.content).toContain("Можно ли увеличить площадь?");
  });

  it("no similar decisions: the model is told so and found = 0", async () => {
    const { events, provider } = await run({
      withCases: false,
      answer: "## Суть\nПо закону так.\n\n## Примеры решений\nВ базе похожих дел не нашлось.",
    });
    const user = provider.requests.find((r) => r.model === testModels.synth)!.messages.at(-1)!.content;
    expect(user).toContain("подходящих решений в базе не найдено");
    const fin = events.find((e) => e.type === "final");
    expect(fin).toMatchObject({ type: "final", found: 0 });
  });

  it("the model saying nothing similar was found also zeroes the count", async () => {
    const { events } = await run({ answer: "## Примеры решений\nВ базе похожих дел не нашлось." });
    expect(events.find((e) => e.type === "final")).toMatchObject({ found: 0 });
  });

  it("an unusable planner without a chosen domain is a clear error event", async () => {
    const provider = new MockProvider({ [testModels.decision]: new Error("boom") });
    const { llm } = createTestClient(provider, { retry: { attempts: 1 } });
    const events: ChatEvent[] = [];
    await runChat({ question: "вопрос про землю", jurisdiction: "ru" }, (e) => events.push(e), { llm, registry, acts: [], gather: async () => evidence(true) });
    expect(events.at(-1)).toEqual({ type: "error", message: "Не удалось определить направление вопроса. Выберите направление вручную и повторите." });
  });

  it("an unusable planner with a chosen domain searches by the raw question and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const provider = new MockProvider({ [testModels.decision]: new Error("boom"), [testModels.synth]: "## Суть\nДа." });
    const { llm } = createTestClient(provider, { retry: { attempts: 1 } });
    const queries: string[] = [];
    await runChat({ question: "вопрос про землю ".repeat(200), jurisdiction: "ru", domain: "civil/land" }, () => {}, {
      llm,
      registry,
      acts: [],
      gather: async (q) => (queries.push(q), evidence(true)),
    });
    expect(queries).toEqual(["вопрос про землю ".repeat(200).slice(0, 400)]);
    expect(warn.mock.calls.filter(([m]) => String(m).includes("chat plan failed"))).toHaveLength(1);
    warn.mockRestore();
  });

  it("answers with a clear error when the database search hangs", async () => {
    const { llm } = createTestClient(new MockProvider({ [testModels.decision]: { domain: "civil/land", search_query: "q1", norms: [] } }));
    const events: ChatEvent[] = [];
    await runChat({ question: "Вопрос?", jurisdiction: "ru" }, (e) => events.push(e), { llm, registry, acts: [], searchTimeoutMs: 20, gather: () => new Promise(() => {}) });
    expect(events.at(-1)).toEqual({ type: "error", message: "Поиск по базе занял слишком много времени, попробуйте через минуту" });
  });

  it("does not search the database for a client that is already gone", async () => {
    const gather = vi.fn(async () => evidence(true));
    const { llm } = createTestClient(new MockProvider({ [testModels.decision]: new Error("aborted") }), { retry: { attempts: 1 } });
    await runChat({ question: "Вопрос?", jurisdiction: "ru", domain: "civil/land" }, () => {}, { llm, registry, acts: [], signal: AbortSignal.abort(), gather });
    expect(gather).not.toHaveBeenCalled();
  });

  it("tells when decisions were found without the search by meaning", async () => {
    const { llm } = createTestClient(new MockProvider({ [testModels.decision]: { domain: "civil/land", search_query: "q1", norms: [] }, [testModels.synth]: "## Суть\nДа [C1]." }));
    const events: ChatEvent[] = [];
    await runChat({ question: "Вопрос?", jurisdiction: "ru" }, (e) => events.push(e), { llm, registry, acts: [], gather: async () => ({ ...evidence(true), wordsOnly: true }) });
    const fin = events.at(-1);
    if (fin?.type !== "final") throw new Error("no final");
    expect(fin.found).toBe(2);
    expect(fin.warnings?.join()).toContain("поиск по смыслу недоступен");
    expect(fin.wordsOnly).toBe(true);
    expect(fin.truncated).toBeUndefined();
  });

  it("tells when the model stopped at the length limit", async () => {
    const provider = new MockProvider({ [testModels.decision]: { search_query: "q1", norms: [] }, [testModels.synth]: "## Суть\nДа [C1], но" });
    const stream = provider.stream.bind(provider);
    provider.stream = async (req, onDelta) => ({ ...(await stream(req, onDelta)), finishReason: "length" });
    const { llm } = createTestClient(provider);
    const events: ChatEvent[] = [];
    await runChat({ question: "Вопрос?", jurisdiction: "ru", domain: "civil/land" }, (e) => events.push(e), { llm, registry, acts: [], gather: async () => evidence(true) });
    expect(events.at(-1)).toMatchObject({ type: "final", truncated: true });
  });
});

import { dropCaseLinks } from "./run";

describe("no similar decisions", () => {
  it("drops the case links the model left behind", () => {
    const t = "Давность три года [1](/cases/abc?o=1&l=2#quote) [2](/cases/def). Норма **ст. 196 ГК РФ**.";
    expect(dropCaseLinks(t)).toBe("Давность три года. Норма **ст. 196 ГК РФ**.");
  });
});

describe("examples always carry a verbatim quote", () => {
  const ex = (text: string) => ensureExampleQuotes({ text, cases, decisionTexts });

  it("substitutes the best-overlapping verbatim sentence when the model quote is fabricated", () => {
    const r = ex("## Примеры решений\n- [C1] — суд учёл фактическое землепользование более пятнадцати лет. «выдуманная цитата которой нет в тексте решения вообще»");
    expect(r.substituted).toBe(1);
    const final = verify(r.text);
    expect(final.quotes).toEqual({ verified: 1, rejected: 0 });
    expect(final.text).toContain("«Суд установил, что фактическое землепользование существует более пятнадцати лет.»");
  });

  it("removes an example when no sentence fits, and never leaves one without a quote", () => {
    const r = ex("## Примеры решений\n- [C2] — суд рассмотрел вопрос границ и межевания участка.\n- [C9] — несуществующее дело");
    expect(r.removed).toBe(2);
    expect(r.text).not.toMatch(/^- /m);
  });

  it("keeps an example whose quote verifies and the no-cases line", () => {
    const keep = "## Примеры решений\n- [C2] — суд: «Взыскать неустойку в размере 5000 рублей»";
    expect(ex(keep).text).toBe(keep);
    const none = "## Примеры решений\n- В базе похожих дел не нашлось.";
    expect(ex(none).text).toBe(none);
  });

  it("pickSentence needs overlap with the claim", () => {
    expect(pickSentence(TEXT_A, "кошки и собаки на улице города", 1)).toBeNull();
  });
});

describe("norms only from what was found", () => {
  it("removes unknown articles from the Нормы section and flags them elsewhere", () => {
    const text = "## Суть\nСм. ст. 61 ГПК РФ и ст. 11.9 ЗК РФ.\n\n## Нормы\n- **ст. 11.9 ЗК РФ** — размеры\n- ст. 999 ГК РФ — выдумка\n- [N5] — нет такой";
    const r = checkNorms(text, norms, cases);
    expect(r.unverified).toEqual(["61", "999"]);
    expect(r.text).toContain("ст. 61 ГПК РФ (не проверено по базе)");
    expect(r.text).not.toContain("выдумка");
    expect(r.text).toContain("**ст. 11.9 ЗК РФ** — размеры");
  });

  it("a hyphenated article is not the article before the hyphen", () => {
    const added = [{ ...norms[0]!, label: "ст. 123.16-1" }];
    expect(checkNorms("Применима ст. 123.16-1 ГК РФ.", added, cases).unverified).toEqual([]);
    const r = checkNorms("Применима ст. 123.16 ГК РФ.", added, cases);
    expect(r.unverified).toEqual(["123.16"]);
    expect(checkNorms("Есть ст. 123.16-1 и ст. 123.16 ГК РФ.", added, cases).text).toContain("ст. 123.16-1 и ст. 123.16 ГК РФ (не проверено по базе)");
    expect(checkNorms("Применима ст. 11.9-1 ЗК РФ.", norms, cases).text).toContain("ст. 11.9-1 ЗК РФ (не проверено по базе)");
  });

  it("an article quoted in a shown fragment counts as found", () => {
    const withArt = [{ ...cases[0]!, text: "по правилам ст. 39 Закона о кадастре" }];
    expect(checkNorms("Применима ст. 39 закона.", norms, withArt).unverified).toEqual([]);
  });
});

describe("mixed Latin/Cyrillic words", () => {
  it("fixes words whose Latin letters all have Cyrillic twins", () => {
    const r = fixMixedScripts("Участок поставлен на кaдaстровый учёт, площaдь уточнена.");
    expect(r.text).toBe("Участок поставлен на кадастровый учёт, площадь уточнена.");
    expect(r.fixed).toHaveLength(2);
    expect(r.unfixed).toEqual([]);
  });

  it("reports the unfixable ones and leaves quotations alone", () => {
    const r = fixMixedScripts("Право registroванной сделки. «кaдастр»");
    expect(r.text).toBe("Право registroванной сделки. «кaдастр»");
    expect(r.unfixed).toEqual(["registroванной"]);
  });

  it("reports whole Latin words but not link targets", () => {
    const r = fixMixedScripts("Это strongly важно [1](/cases/abcd?o=1#quote).");
    expect(r.latin).toEqual(["strongly"]);
  });

  it("surfaces warnings in the final event", async () => {
    const { events } = await run({ answer: "## Суть\nПредмет registroванной сделки [C1], площaдь [C2]." });
    const fin = events.find((e) => e.type === "final");
    if (fin?.type !== "final") throw new Error("no final");
    expect(fin.warnings?.join(" ")).toContain("registroванной");
    expect(fin.text).toContain("площадь");
  });
});

describe("user-facing errors", () => {
  it("hides SQL for a dead database and for other failures", async () => {
    const { userErrorMessage } = await import("./errors");
    const sqlErr = Object.assign(new Error("Failed query: select c.id from chunks params: 1,2"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5433"), { code: "ECONNREFUSED" }),
    });
    expect(userErrorMessage(sqlErr)).toBe("База данных недоступна, попробуйте через минуту");
    const other = userErrorMessage(new Error("Failed query: select 1 params: x"));
    expect(other).toBe("Не удалось получить ответ, попробуйте ещё раз");
  });

  it("runChat emits only the safe message", async () => {
    const { llm } = createTestClient(new MockProvider({ [testModels.decision]: { domain: "civil/land", search_query: "q", norms: [] }, [testModels.synth]: "x" }));
    const events: ChatEvent[] = [];
    await runChat({ question: "Вопрос про землю?", jurisdiction: "ru", domain: "civil/land" }, (e) => events.push(e), {
      llm,
      registry,
      acts: [],
      gather: async () => {
        throw Object.assign(new Error("Failed query: select c.id as chunk_id params: 1"), { cause: { code: "ECONNREFUSED" } });
      },
    });
    const err = events.find((e) => e.type === "error");
    expect(err).toMatchObject({ message: "База данных недоступна, попробуйте через минуту" });
    expect(JSON.stringify(events)).not.toMatch(/select|params/i);
  });
});
