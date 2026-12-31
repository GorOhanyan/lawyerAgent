/**
 * Written references to norms: "п. 32 ч. 1 ст. 26 Закона № 218-ФЗ", "часть первая статьи 35 Жилищного кодекса РФ".
 * Only references with a single reading are parsed; lists and ranges ("ст. 15, 1064", "ст. 309-310") are not guessed.
 */
import type { ActRef, ParsedProvisionRef, ProvisionRefFormat } from "@/plugins/registry";

interface Code {
  short: string;
  /** Full name in any case form; the abbreviation is matched separately. */
  name: RegExp;
  abbreviation: string;
  /** Official numbers with the year of adoption (a code may consist of several laws). */
  laws: [number: string, year: number][];
  /** The law that brought the code into force, if the catalog of acts has it: an act of its own. */
  intro?: [number: string, year: number];
}

const code = (short: string, name: string, abbreviation: string, ...laws: Code["laws"]): Code =>
  ({ short, name: new RegExp(name, "iu"), abbreviation, laws });

/** Codes are recognised whether or not they are loaded: a reference to one of them is never a reference to another act. */
const CODES: Code[] = [
  code("ГПК РФ", "гражданск[а-я]+\\s+процессуальн[а-я]+\\s+кодекс[а-я]*", "ГПК", ["138-ФЗ", 2002]),
  code("АПК РФ", "арбитражн[а-я]+\\s+процессуальн[а-я]+\\s+кодекс[а-я]*", "АПК", ["95-ФЗ", 2002]),
  code("УПК РФ", "уголовно-процессуальн[а-я]+\\s+кодекс[а-я]*", "УПК", ["174-ФЗ", 2001]),
  code("УИК РФ", "уголовно-исполнительн[а-я]+\\s+кодекс[а-я]*", "УИК", ["1-ФЗ", 1997]),
  code("КАС РФ", "кодекс[а-я]*\\s+административного\\s+судопроизводства", "КАС", ["21-ФЗ", 2015]),
  code("КоАП РФ", "кодекс[а-я]*\\s+(?:РФ\\s+|Российской\\s+Федерации\\s+)?об\\s+административных\\s+правонарушениях", "КоАП", ["195-ФЗ", 2001]),
  code("ГК РФ", "гражданск[а-я]+\\s+кодекс[а-я]*", "ГК", ["51-ФЗ", 1994], ["14-ФЗ", 1996], ["146-ФЗ", 2001], ["230-ФЗ", 2006]),
  { ...code("ЖК РФ", "жилищн[а-я]+\\s+кодекс[а-я]*", "ЖК", ["188-ФЗ", 2004]), intro: ["189-ФЗ", 2004] },
  { ...code("ЗК РФ", "земельн[а-я]+\\s+кодекс[а-я]*", "ЗК", ["136-ФЗ", 2001]), intro: ["137-ФЗ", 2001] },
  code("СК РФ", "семейн[а-я]+\\s+кодекс[а-я]*", "СК", ["223-ФЗ", 1995]),
  code("ТК РФ", "трудов[а-я]+\\s+кодекс[а-я]*", "ТК", ["197-ФЗ", 2001]),
  code("УК РФ", "уголовн[а-я]+\\s+кодекс[а-я]*", "УК", ["63-ФЗ", 1996]),
  code("НК РФ", "налогов[а-я]+\\s+кодекс[а-я]*", "НК", ["146-ФЗ", 1998], ["117-ФЗ", 2000]),
  code("БК РФ", "бюджетн[а-я]+\\s+кодекс[а-я]*", "БК", ["145-ФЗ", 1998]),
  code("ГрК РФ", "градостроительн[а-я]+\\s+кодекс[а-я]*", "ГрК", ["190-ФЗ", 2004]),
  code("ЛК РФ", "лесн[а-я]+\\s+кодекс[а-я]*", "ЛК", ["200-ФЗ", 2006]),
  code("ВК РФ", "водн[а-я]+\\s+кодекс[а-я]*", "ВК", ["74-ФЗ", 2006]),
];

const NUM = "\\d+(?:\\.\\d+)*";
/**
 * Also "123.16-1", "341.1-4": an article inserted between two others. Only after a dot and with a small index:
 * "309-310", "39.1-40", "39.1-39.20" are ranges.
 */
const ARTICLE_NUM = `\\d+(?:\\.\\d+)+-(?:1\\d|[1-9])(?![\\d.]*\\d)|${NUM}`;
const ORDINALS = ["перв", "втор", "трет", "четверт", "пят", "шест", "седьм", "восьм", "девят", "десят"];
const ORDINAL = `(?:${ORDINALS.join("|")})(?:ая|ой|ую|ый|ого|ом|ий|ья|ьей|ью|ьего)`;
/** Not a letter before / after: JavaScript's \b does not know Cyrillic. */
const START = "(?<![\\p{L}\\p{N}])";
const END = "(?![\\p{L}\\p{N}])";
const SUPERSCRIPTS = "⁰¹²³⁴⁵⁶⁷⁸⁹";

const ARTICLE = `${START}(?:ст(?:ат(?:ь(?:я|и|е|ю|ей|ям|ями|ях)|ей))?(?![\\p{L}]))\\.?`;
const PART = `${START}ч(?:аст(?:ь|и|ью|ей|ям|ями|ях))?(?![\\p{L}])\\.?`;
const SUBITEM = `${START}(?:подпункт[а-я]*|подп(?![\\p{L}])\\.?|пп(?![\\p{L}])\\.?)`;
const ITEM = `${START}(?:пункт[а-я]*|п(?![\\p{L}])\\.?)`;
const PARAGRAPH = `${START}(?:абзац[а-я]*|абз(?![\\p{L}])\\.?)`;

/** Something after the number continues it: "15, 1064", "309-310", "15 и 16", "222-1", "15а". */
const CONTINUES = new RegExp(`^(?:\\p{L}|\\s*(?:,|;|/|и|или|-|–|—)\\s*\\d)`, "u");

export const provisionRef: ProvisionRefFormat = {
  parse(rawRef): ParsedProvisionRef {
    const text = clean(rawRef);
    return { act: parseAct(text), unit: parseUnit(text) };
  },
  nameOfAct({ title, number, adoptedAt }) {
    // by the number and year of adoption; else the title must be the name of the code and nothing else
    const year = Number(adoptedAt?.slice(0, 4));
    const byNumber = CODES.find((c) => c.laws.some(([n, y]) => n === number && y === year));
    if (byNumber) return byNumber.short;
    const name = clean(title);
    const whole = (c: Code) =>
      new RegExp(`^(?:${c.name.source})(?:\\s+(?:РФ|Российской\\s+Федерации))?(?:[\\s.,]+часть\\s+[а-я]+)?\\.?$`, "iu");
    return CODES.find((c) => whole(c).test(name))?.short ?? null;
  },
};

function clean(raw: string): string {
  return raw
    .replace(/[\s\u00a0\u2009]+/g, " ")
    .replace(/[\u2010\u2011]/g, "-")
    // "ФЗN51-ФЗ", "1994N51-ФЗ": the number sign stuck to the word before it
    .replace(/(?<=[\p{L}\p{N}])(?=N\s*\d)/gu, " ")
    .replace(/ё/g, "е")
    .replace(/Ё/g, "Е")
    .replace(new RegExp(`(\\d)([${SUPERSCRIPTS}]+)`, "g"), (_, d: string, sup: string) => `${d}.${[...sup].map((c) => SUPERSCRIPTS.indexOf(c)).join("")}`)
    // the amending act is not the cited one: "(в ред. Федерального закона от ... № ...)"
    .replace(/\((?:(?:в\s+)?ред|с\s+изм|действу|далее)[^()]*\)/giu, " ")
    .replace(/[,\s]\s*в\s+ред(?:\.|акции)\s.*$/iu, "")
    // parts of the Civil and Tax codes are separate laws, not parts of an article: "части первой ГК РФ", "ГК РФ (часть вторая)"
    .replace(new RegExp(`${PART}\\s*(?:\\d|${ORDINAL})\\s+(?=(?:ГК|НК)${END}|(?:гражданск|налогов)[а-я]+\\s+кодекс)`, "giu"), " ")
    .replace(new RegExp(`\\(\\s*${PART}\\s*(?:\\d|${ORDINAL})\\s*\\)`, "giu"), " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Article, part, item
// ---------------------------------------------------------------------------

/** The single number after `marker`; undefined: the marker is absent; null: several numbers, or not a plain number. */
function single(text: string, marker: string, numbers = NUM): string | null | undefined {
  const found = [...text.matchAll(new RegExp(marker, "giu"))];
  if (found.length === 0) return undefined;
  if (found.length > 1) return null;
  const rest = text.slice(found[0]!.index + found[0]![0].length);
  const number = new RegExp(`^\\s*(${numbers})`).exec(rest);
  if (number) return CONTINUES.test(rest.slice(number[0].length)) ? null : number[1]!;
  const word = new RegExp(`^\\s*(${ORDINAL})${END}`, "iu").exec(rest);
  if (!word || new RegExp(`^\\s*(?:,|и|или|-|–)\\s*${ORDINAL}`, "iu").test(rest.slice(word[0].length))) return null;
  return String(ORDINALS.findIndex((o) => word[1]!.toLowerCase().startsWith(o)) + 1);
}

function parseUnit(text: string): ParsedProvisionRef["unit"] {
  // paragraphs and lettered subitems are not stored on their own: the unit that contains them is meant
  const words = text
    .replace(/[«"“„][^«»"“”„]{4,}[»"”]/gu, " ")
    .replace(new RegExp(`${PARAGRAPH}\\s*(?:(?:${NUM}|${ORDINAL})${END}(?:\\s*(?:,|и|-|–)\\s*(?=\\d|${ORDINAL}))?\\s*)+`, "giu"), " ")
    .replace(new RegExp(`${SUBITEM}\\s*[«"“„]?[а-я][»"”]?${END}\\)?`, "giu"), " ");
  if (new RegExp(PARAGRAPH, "iu").test(words)) return null;

  const article = single(words, ARTICLE, ARTICLE_NUM);
  const part = single(words, PART);
  const item = single(words, ITEM);
  const subitem = single(words, SUBITEM);
  if (!article || part === null || item === null || subitem === null) return null;
  if (item === undefined) return { article, part: part ?? null, item: subitem ?? null };
  // "подп. 3 п. 1 ст. 40": such a "пункт" is numbered "1." and is stored as a part, its "подпункт" as an item
  if (subitem !== undefined && part === undefined) return { article, part: item, item: subitem };
  return { article, part: part ?? null, item };
}

// ---------------------------------------------------------------------------
// Act
// ---------------------------------------------------------------------------

const QUOTED = /[«"“„]([^«»"“”„]{4,})[»"”]?/u;
/** Acts below a law, and acts of courts: they mention the laws they explain. */
const NOT_A_LAW = /постановлени|пленум|обзор|приказ|(?<![\p{L}])указ(?:а|у|ом|е)?(?![\p{L}])|правил|инструкци|письм|определени|конвенци|конституци/iu;
/** Laws about other laws: "О введении в действие Жилищного кодекса", "О внесении изменений в Гражданский кодекс". */
const ABOUT_ANOTHER_ACT = /введени[а-я]*\s+в\s+действие|внесени[а-я]*\s+изменени/iu;
/** Codes of the RSFSR and of other states and regions share their names with the federal ones. */
const FOREIGN = /^\s*(?:РСФСР|СССР|[А-Я]*ССР|Республик|Украин)/iu;
const INTRO_LAW = /(?<![\p{L}])вводн[а-я]+\s+(?:федеральн[а-я]+\s+)?закон/iu;
/** What stands before the name of the code in the name of a law of introduction. */
const INTRO_OF = new RegExp(`${START}(?:вводн[а-я]+\\s+(?:федеральн[а-я]+\\s+)?закон[а-я]*(?:\\s+к)?|о\\s+введении\\s+в\\s+действие)\\s+`, "giu");

function parseAct(text: string): ActRef | null {
  const outside = text
    .replace(new RegExp(QUOTED, "gu"), " ")
    // "ст. 9 ФЗ № 151": 9 is not the number of the law
    .replace(new RegExp(`(?:${ARTICLE}|${PART}|${SUBITEM}|${ITEM}|${PARAGRAPH})\\s*${NUM}(?:\\s*(?:,|;|и|-|–|—)\\s*${NUM}(?![/-]))*`, "giu"), " ");
  const numbers = lawNumbers(outside);
  if (numbers === null) return null;

  // "Вводного закона к ЖК РФ", "о введении в действие ЖК РФ": the law of introduction, never the code itself
  const intro = introductions(text);
  if (intro && !NOT_A_LAW.test(outside)) {
    if (namedCodes(intro.rest).length > 0 || intro.of.size > 1) return null; // another act is cited as well
    const [target] = intro.of.values();
    if (target && numbers.length === 0) {
      const { code, foreign } = target;
      if (foreign || !code.intro) return { name: `вводный закон к ${foreign ? `${code.abbreviation} ${foreign}` : code.short}`, exact: true };
      const [number, year] = code.intro;
      return { name: number, exact: true, year: yearOf(text) ?? year };
    }
  }

  const codes = ABOUT_ANOTHER_ACT.test(outside) ? [] : namedCodes(outside);
  if (codes.length > 1) return null;
  if (codes.length === 1) {
    const [named] = codes;
    if (NOT_A_LAW.test(outside)) return null;
    if (named!.foreign) return { name: `${named!.code.abbreviation} ${named!.foreign}`, exact: true };
    // a number next to the code is its own, otherwise two acts are cited
    if (numbers.some((n) => !named!.code.laws.some(([number]) => number === n.number))) return null;
    return { name: named!.code.short, exact: true };
  }

  if (numbers.length > 1) return null;
  if (numbers.length === 1) {
    const { number, year } = numbers[0]!;
    const ofCode = CODES.find((c) => c.laws.some(([n, y]) => n === number && y === year));
    if (ofCode) return { name: ofCode.short, exact: true };
    return { name: number, exact: true, ...(year ? { year } : {}) };
  }
  if (NOT_A_LAW.test(outside)) return null;
  return titledAct(text, outside);
}

/** Mentions of laws of introduction: the codes they bring into force, and the text without these mentions. */
function introductions(text: string): { of: Map<string, { code: Code; foreign?: string }>; rest: string } | null {
  const plain = text.replace(/[«»"“”„]/g, " ").replace(/\s+/g, " ");
  if (/внесени[а-я]*\s+изменени/iu.test(plain)) return null;
  const of = new Map<string, { code: Code; foreign?: string }>();
  let rest = plain;
  for (const m of plain.matchAll(INTRO_OF)) {
    const after = plain.slice(m.index + m[0].length);
    for (const code of CODES) {
      const named = new RegExp(`^(?:${code.name.source}|${code.abbreviation}${END})`, "iu").exec(after);
      if (!named) continue;
      const foreign = FOREIGN.exec(after.slice(named[0].length))?.[0].trim();
      of.set(`${code.short}|${foreign ?? ""}`, { code, foreign });
      const length = m[0].length + named[0].length;
      rest = rest.slice(0, m.index) + " ".repeat(length) + rest.slice(m.index + length);
      break;
    }
  }
  return of.size > 0 || INTRO_LAW.test(plain) ? { of, rest } : null;
}

function namedCodes(text: string): { code: Code; foreign?: string }[] {
  const found = new Map<string, { code: Code; foreign?: string }>();
  let rest = text;
  for (const c of CODES) {
    // full names go longest first ("гражданский процессуальный кодекс" is not "гражданский кодекс"), each is cut out once read
    const pattern = new RegExp(`${START}(?:${c.name.source}|${c.abbreviation}${END})`, "giu");
    rest = rest.replace(pattern, (match, ...args) => {
      const offset = args.at(-2) as number;
      const source = args.at(-1) as string;
      const foreign = FOREIGN.exec(source.slice(offset + match.length))?.[0].trim();
      found.set(`${c.short}|${foreign ?? ""}`, { code: c, foreign });
      return " ".repeat(match.length);
    });
  }
  return [...found.values()];
}

/** Official numbers of the acts in a reference; null: a number is there but cannot be read for certain. */
function lawNumbers(text: string): { number: string; year?: number }[] | null {
  const found = new Map<string, { number: string; year?: number }>();
  const spans = [
    ...text.matchAll(/(?:№|(?<![\p{L}\p{N}])N)\s*(\d+(?:[/-]\d+)*(?:\s?-?\s?(?:ФКЗ|ФЗ)|-[А-ЯA-Z]+)?)(?![\p{L}\p{N}])/giu),
    ...text.matchAll(/(?<![\p{L}\p{N}№/-])(\d+(?:-\d+)?\s?-?\s?(?:ФКЗ|ФЗ))(?![\p{L}\p{N}])/giu),
    ...text.matchAll(/(?<![\p{L}\p{N}])(?:ФКЗ|ФЗ)\s?-\s?(\d+(?:-\d+)?)(?![\p{L}\p{N}-])/giu),
  ];
  for (const m of spans) {
    let number = m[1]!.toUpperCase().replace(/\s/g, "").replace(/(\d)(ФКЗ|ФЗ)$/, "$1-$2").replace(/^(\d+)-I$/, "$1-1");
    if (/^\d+$/.test(number)) {
      // "ФЗ № 218", "ФЗ-218" is 218-ФЗ; a bare number of another act is a number only for a non-law
      const kind = /ФКЗ|конституционн/iu.test(text) ? "ФКЗ" : /ФЗ|федеральн[а-я]+\s+закон/iu.test(text) ? "ФЗ" : null;
      if (kind) number = `${number}-${kind}`;
      else if (!NOT_A_LAW.test(text)) return null;
    }
    const year = yearOf(text);
    found.set(number, { number, ...(year ? { year } : {}) });
  }
  return [...found.values()];
}

/** Year of the only date in the reference ("от 13.07.2015", "от 13 июля 2015 года"). */
function yearOf(text: string): number | undefined {
  const dates = [...text.matchAll(/(?<![\p{L}\p{N}])от\s+(?:\d{1,2}\.\d{1,2}\.(\d{4})|\d{1,2}\s+[а-я]+\s+(\d{4}))/giu)];
  return dates.length === 1 ? Number(dates[0]![1] ?? dates[0]![2]) : undefined;
}

/** A law cited by its title: "Закона РФ «О защите прав потребителей»", "Закона об ипотеке". */
function titledAct(text: string, outside: string): ActRef | null {
  if (/(?<![\p{L}])З[оО]?ЗПП(?![\p{L}])/u.test(outside)) return { name: "2300-1", exact: true };
  const quoted = QUOTED.exec(text)?.[1]?.trim();
  if (quoted && !ABOUT_ANOTHER_ACT.test(quoted) && namedCodes(quoted).length === 0) return { name: quoted, exact: false };
  const free = /(?<![\p{L}])закон[а-я]*\s+(?:РФ\s+|Российской\s+Федерации\s+)?(?:от\s+[\d.]+\s+)?(об?\s+\p{L}.*)$/iu.exec(outside)?.[1]?.replace(/[\s.,;]+$/, "");
  if (quoted || !free || ABOUT_ANOTHER_ACT.test(free) || namedCodes(free).length > 0) return null;
  return { name: `Закон ${free}`, exact: false };
}
