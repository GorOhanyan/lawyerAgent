import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadProvisionContext } from "@/core/analytics/scenarios";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import type { LegislationDb } from "@/core/ingest/legislation";
import { createTestDb } from "@/core/ingest/practice/testing";
import type { ParsedQuery } from "@/core/types";
import { getRegistry } from "@/plugins/registry";
import { findAct, pathCandidates, refFormatOf, resolveProvisions, selectAct, type ActRow } from "./provisions";

const act = (o: Partial<ActRow> & { id: string }): ActRow => ({ externalId: o.id, title: "Закон", shortTitle: null, number: null, ...o });
const acts = [
  act({ id: "zhk", shortTitle: "ЖК РФ", title: "Жилищный кодекс Российской Федерации", number: "188-ФЗ" }),
  act({ id: "gk", shortTitle: "ГК РФ", title: "Гражданский кодекс Российской Федерации (часть первая)", number: "51-ФЗ" }),
  act({ id: "reg", shortTitle: null, title: "О государственной регистрации недвижимости", number: "218-ФЗ" }),
];

describe("findAct", () => {
  it("matches short title, number and a number inside a longer reference", () => {
    expect(findAct(acts, "ЖК РФ")?.id).toBe("zhk");
    expect(findAct(acts, "жк рф")?.id).toBe("zhk");
    expect(findAct(acts, "218-ФЗ")?.id).toBe("reg");
    expect(findAct(acts, "Федерального закона № 218-ФЗ")?.id).toBe("reg");
    expect(findAct(acts, "Гражданский кодекс")?.id).toBe("gk");
  });
  it("a number matches as a whole, not as a part of a longer number", () => {
    expect(findAct(acts, "151-ФЗ")).toBeNull();
    expect(findAct(acts, "Федерального закона № 1218-ФЗ")).toBeNull();
    expect(findAct([act({ id: "zpp", number: "2300-1" })], "Закон РФ № 2300-11")).toBeNull();
    expect(findAct(acts, "Закона№51-ФЗ")?.id).toBe("gk");
    expect(findAct(acts, "(218-ФЗ)")?.id).toBe("reg");
    expect(findAct(acts, "N51-ФЗ")?.id).toBe("gk");
    expect(findAct(acts, "ФЗN51-ФЗ")?.id).toBe("gk");
    expect(findAct(acts, "N151-ФЗ")).toBeNull();
  });
  it("a short title matches as whole words and only when it is specific", () => {
    const laws = [
      act({ id: "zpp", shortTitle: "Закон о защите прав потребителей", title: "О защите прав потребителей", number: "2300-1" }),
      act({ id: "apk", shortTitle: "АПК РФ", number: "95-ФЗ" }),
      act({ id: "zhk", shortTitle: "ЖК РФ", number: "188-ФЗ" }),
      act({ id: "intro", shortTitle: "Закон о введении в действие ЖК РФ", title: "О введении в действие Жилищного кодекса Российской Федерации", number: "189-ФЗ" }),
    ];
    expect(findAct(laws, "Закон")).toBeNull(); // every law has this word in its short title
    expect(findAct(laws, "ПК РФ")).toBeNull(); // the tail of "АПК РФ"
    expect(findAct(laws, "защите прав потребителей")?.id).toBe("zpp");
    expect(findAct(laws, "Закона РФ «О защите прав потребителей»")?.id).toBe("zpp");
    expect(findAct(laws, "ст. 5 Закон о введении в действие ЖК РФ")?.id).toBe("intro"); // the longest match wins
    expect(findAct(laws, "Жилищного кодекса Российской Федерации")).toBeNull(); // only a fragment of another act's title
  });
  it("returns null for unknown or empty references", () => {
    expect(findAct(acts, "КоАП РФ")).toBeNull();
    expect(findAct(acts, null)).toBeNull();
  });
});

describe("selectAct with the parser of the jurisdiction", () => {
  const format = refFormatOf("ru")!;
  const pick = (laws: ActRow[], hint: string) => selectAct(laws, hint, format)?.id ?? null;
  const koapTitle = "Кодекс Российской Федерации об административных правонарушениях";
  const kasTitle = "Кодекс административного судопроизводства Российской Федерации";
  /** Imported from files: these codes get no short title. */
  const codes = [
    act({ id: "koap", title: koapTitle, number: "195-ФЗ", adoptedAt: "2001-12-30" }),
    act({ id: "kas", title: kasTitle, number: "21-ФЗ", adoptedAt: "2015-03-08" }),
  ];

  it("knows a code without a short title by its name", () => {
    expect(pick(codes, "КоАП РФ")).toBe("koap");
    expect(pick(codes, "Кодекса Российской Федерации об административных правонарушениях")).toBe("koap");
    expect(pick(codes, "КАС РФ")).toBe("kas");
    expect(pick([act({ id: "koap", title: koapTitle })], "КоАП РФ")).toBe("koap");
  });

  it("does not take another law for the code", () => {
    const about = [
      act({ id: "intro", title: `О введении в действие ${kasTitle}`, number: "22-ФЗ", adoptedAt: "2015-03-08" }),
      act({ id: "amend", title: "О внесении изменений в Кодекс Российской Федерации об административных правонарушениях", number: "1-ФЗ" }),
    ];
    expect(pick(about, "КАС РФ")).toBeNull();
    expect(pick(about, "КоАП РФ")).toBeNull();
    expect(pick(codes, "ГК РФ")).toBeNull();
    expect(pick(codes, "Федерального закона № 1195-ФЗ")).toBeNull();
  });

  it("leads a law of introduction to that law and never to the code", () => {
    const zhk = act({ id: "zhk", shortTitle: "ЖК РФ", number: "188-ФЗ", adoptedAt: "2004-12-29" });
    const intro = act({ id: "intro", shortTitle: "Закон о введении в действие ЖК РФ", number: "189-ФЗ", adoptedAt: "2004-12-29" });
    for (const hint of ["Вводного закона к ЖК РФ", "Федерального закона о введении в действие ЖК РФ"]) {
      expect(pick([zhk, intro], hint)).toBe("intro");
      expect(pick([zhk], hint)).toBeNull();
    }
  });
});

describe("pathCandidates", () => {
  it("builds stored provision paths, deepest first", () => {
    expect(pathCandidates({ article: "26", part: "2", item: "32" })).toEqual(["art:26/part:2/item:32", "art:26/part:2", "art:26"]);
    expect(pathCandidates({ article: "ст. 222", part: null, item: null })).toEqual(["art:222"]);
    expect(pathCandidates({ article: "29", part: "ч. 4", item: null })).toEqual(["art:29/part:4", "art:29"]);
  });
  it("keeps an item cited without a part: it is stored either as an item or as a numbered part", () => {
    expect(pathCandidates({ article: "81", part: null, item: "2" })).toEqual(["art:81/item:2", "art:81/part:2", "art:81"]);
    expect(pathCandidates({ article: "81", part: null, item: "пп. 2" })[0]).toBe("art:81/item:2");
    expect(pathCandidates({ article: "81", part: null, item: "подпункт 2" })[0]).toBe("art:81/item:2");
  });
  it("part 1 is often not numbered in the text, so its items are also looked up directly under the article", () => {
    expect(pathCandidates({ article: "81", part: "1", item: "2" })).toEqual(["art:81/part:1/item:2", "art:81/item:2", "art:81/part:1", "art:81"]);
  });
  it("needs an article", () => {
    expect(pathCandidates({ article: null, part: "1", item: null })).toEqual([]);
  });
});

/** The act is named in a decision in the usual words, not by the short title stored with it. */
describe("resolveProvisions: names of acts", () => {
  let store: LegislationDb;
  let close: () => Promise<void>;
  /** Provision id of "ст. 1" by the short title of its act. */
  const art: Record<string, string> = {};

  beforeAll(async () => {
    const ctx = await createTestDb();
    close = ctx.close;
    store = ctx.db as unknown as LegislationDb;
    await syncPlugins(store as never, getRegistry());
    const stored: [shortTitle: string, number: string, adoptedAt: string, title: string][] = [
      ["ГК РФ", "51-ФЗ", "1994-11-30", "Гражданский кодекс Российской Федерации"],
      ["ЖК РФ", "188-ФЗ", "2004-12-29", "Жилищный кодекс Российской Федерации"],
      ["ТК РФ", "197-ФЗ", "2001-12-30", "Трудовой кодекс Российской Федерации"],
      ["Закон о защите прав потребителей", "2300-1", "1992-02-07", "О защите прав потребителей"],
      ["Закон об ипотеке", "102-ФЗ", "1998-07-16", "Об ипотеке (залоге недвижимости)"],
    ];
    for (const [shortTitle, number, adoptedAt, title] of stored) {
      const [act] = await store
        .insert(schema.acts)
        .values({ jurisdiction: "ru", externalId: number, kind: "law", title, shortTitle, number, adoptedAt })
        .returning();
      const [provision] = await store
        .insert(schema.provisions)
        .values({ actId: act!.id, jurisdiction: "ru", path: "art:1", label: "ст. 1", text: title, validFrom: "2000-01-01", contentHash: number, ftsConfig: "russian" })
        .returning();
      art[shortTitle] = provision!.id;
      if (number !== "51-ФЗ") continue;
      for (const n of ["123.16", "123.16-1"]) {
        const [p] = await store
          .insert(schema.provisions)
          .values({ actId: act!.id, jurisdiction: "ru", path: `art:${n}`, label: `ст. ${n}`, text: n, validFrom: "2000-01-01", contentHash: n, ftsConfig: "russian" })
          .returning();
        art[n] = p!.id;
      }
    }
  });
  afterAll(() => close());

  const resolve = async (name: string) => {
    const [r] = await resolveProvisions({
      db: store, jurisdiction: "ru", domain: "civil/housing", date: "2023-05-01", text: "", warnings: [],
      refs: [{ raw_ref: `ст. 1 ${name}`, act: name, article: "1", part: null, item: null, quote: null }],
    });
    return r!.ref.provision_id;
  };

  it.each([
    ["Гражданского кодекса РФ", "ГК РФ"],
    ["Гражданский кодекс РФ", "ГК РФ"],
    ["ГК Российской Федерации", "ГК РФ"],
    ["Гражданского кодекса Российской Федерации", "ГК РФ"],
    ["Жилищного кодекса РФ", "ЖК РФ"],
    ["ТК Российской Федерации", "ТК РФ"],
    ["Трудового кодекса Российской Федерации", "ТК РФ"],
    ["Закон РФ от 07.02.1992 N 2300-I", "Закон о защите прав потребителей"],
    ["Закона РФ «О защите прав потребителей» N 2300-I", "Закон о защите прав потребителей"],
    ["Закона об ипотеке", "Закон об ипотеке"],
    ["защите прав потребителей", "Закон о защите прав потребителей"],
  ])("%s", async (name, act) => {
    expect(await resolve(name)).toBe(art[act]);
  });

  it.each([
    "151-ФЗ",
    "Федерального закона № 151-ФЗ",
    "Закона РФ от 07.02.1993 N 2300-I", // another year: numbers are repeated every year
    "Земельного кодекса РФ", // a code that is not stored
    "ГК РСФСР",
    "Закон о введении в действие ЖК РФ",
    "Федерального закона о введении в действие ЖК РФ",
    "постановления Пленума о применении ГК РФ",
    "ГК РФ и ЖК РФ",
  ])("no link: %s", async (name) => {
    expect(await resolve(name)).toBeNull();
  });

  it("a hyphenated article is not the article before the hyphen", async () => {
    const found = await resolveProvisions({
      db: store, jurisdiction: "ru", domain: "civil/housing", date: "2023-05-01", text: "", warnings: [],
      refs: ["123.16-1", "123.16"].map((n) => ({ raw_ref: `ст. ${n} ГК РФ`, act: "ГК РФ", article: n, part: null, item: null, quote: null })),
    });
    expect(found.map((r) => r.ref.provision_id)).toEqual([art["123.16-1"], art["123.16"]]);
    const q = { filters: { jurisdiction: "ru", domain: "civil/housing" }, provisions: ["ст. 123.16-1 ГК РФ"] };
    const map = await loadProvisionContext(q as unknown as ParsedQuery, { db: store as never });
    expect(map.map((p) => p.id)).toEqual([art["123.16-1"]]);
  });

  it("the scenario map finds the norms of the question the same way", async () => {
    const q = { filters: { jurisdiction: "ru", domain: "civil/housing" }, provisions: ["ст. 1 Жилищного кодекса РФ", "ст. 1 Земельного кодекса РФ"] };
    const found = await loadProvisionContext(q as unknown as ParsedQuery, { db: store as never });
    expect(found.map((p) => p.id)).toEqual([art["ЖК РФ"]]);
  });
});
