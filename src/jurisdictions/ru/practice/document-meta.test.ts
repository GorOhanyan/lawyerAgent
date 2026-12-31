import { describe, expect, it } from "vitest";
import { extractDecisionMeta, findHeaderDate, matchCourt } from "./document-meta";
import { assembleDecision } from "./folder-source";

/** An appeal act: its own court and date stand in the header, the judgment under appeal is quoted below. */
const APPEAL_HEAD = ["Дело № 33-1000/2026", "АПЕЛЛЯЦИОННОЕ ОПРЕДЕЛЕНИЕ"];
const APPEAL_OWN = ["г. Челябинск 23 апреля 2026 года", "Судебная коллегия по гражданским делам Челябинского областного суда в составе:"];
const APPEAL_QUOTE = [
  "председательствующего Ивановой И.И.,",
  "рассмотрев в открытом судебном заседании гражданское дело по апелляционной жалобе на решение Сосновского районного суда Челябинской области от 07 мая 2025 года",
];
const lines = (...parts: string[][]) => parts.flat().join("\n");

describe("date and court come from the act itself", () => {
  it("appeal: not from the quoted first-instance judgment", () => {
    const m = extractDecisionMeta(lines(APPEAL_HEAD, APPEAL_OWN, APPEAL_QUOTE));
    expect(m.decisionDate).toBe("2026-04-23");
    expect(m.court).toMatch(/Челябинского областного суда/);
    expect(m.courtCode).toBe("appeal_general");
    expect(m.instance).toBe("appeal");
  });

  it("an appeal whose header names neither leaves both empty", () => {
    const m = extractDecisionMeta(lines(APPEAL_HEAD, APPEAL_QUOTE));
    expect(m.decisionDate).toBeUndefined();
    expect(m.court).toBeUndefined();
    expect(m.courtCode).toBeUndefined();
    expect(m.instance).toBe("appeal");
  });

  it("the judge of the first instance named above the heading is not the court of the act", () => {
    for (const above of ["Мировой судья Петрова А.А.", "Судья Советского районного суда г. Казани Петрова А.А.", "Суд первой инстанции: Советский районный суд г. Казани"]) {
      const m = extractDecisionMeta(lines([above], APPEAL_HEAD, APPEAL_OWN, APPEAL_QUOTE));
      expect(m.court, above).toMatch(/Челябинского областного суда/);
    }
  });

  it("a К+ title is read from the first lines only, not from a citation that wraps to a new line", () => {
    const m = extractDecisionMeta(
      lines(APPEAL_HEAD, APPEAL_OWN, ["рассмотрев жалобу на", "решение Сосновского районного суда от 07 мая 2025 года"]),
    );
    expect(m).toMatchObject({ decisionDate: "2026-04-23", courtCode: "appeal_general" });
  });

  it("arbitration appeal: the date of the full text, not of the operative part or of the judgment under appeal", () => {
    const m = extractDecisionMeta(
      lines([
        "ДЕВЯТЫЙ АРБИТРАЖНЫЙ АПЕЛЛЯЦИОННЫЙ СУД",
        "ПОСТАНОВЛЕНИЕ",
        "№ 09АП-1000/2025",
        "Дело № А40-12345/2025",
        "Резолютивная часть постановления объявлена 15 мая 2025 года",
        "Постановление изготовлено в полном объеме 20 мая 2025 года",
        "Девятый арбитражный апелляционный суд в составе: председательствующего судьи Петрова П.П.,",
        "рассмотрев апелляционную жалобу на решение Арбитражного суда города Москвы от 12 марта 2025 года",
      ]),
    );
    expect(m.decisionDate).toBe("2025-05-20");
    expect(m.court).toMatch(/апелляционный суд/i);
    expect(m.courtCode).toBe("appeal_arbitration");
  });

  it("appeal: its own date may stand inside the «рассмотрела …» sentence", () => {
    const m = extractDecisionMeta(
      lines(APPEAL_HEAD, APPEAL_OWN.slice(1), [
        "рассмотрела в открытом судебном заседании в г. Челябинске 28 апреля 2026 г. гражданское дело по иску истца к ответчику",
        "по апелляционной жалобе на решение Сосновского районного суда Челябинской области от 07 мая 2025 года",
      ]),
    );
    expect(m).toMatchObject({ decisionDate: "2026-04-28", courtCode: "appeal_general" });
  });

  it("«р.п.» after a date names a settlement, not a year of birth", () => {
    for (const place of ["года р.п. Чунский", "г. р.п. Знаменка"]) {
      expect(findHeaderDate(`РЕШЕНИЕ\n\n18 ноября 2025 ${place}`), place).toBe("2025-11-18");
    }
    expect(findHeaderDate("РЕШЕНИЕ\nистец, 18 ноября 1975 года рождения")).toBeUndefined();
  });

  it("the day the court received the case is not the date of the act", () => {
    const m = extractDecisionMeta("Дело № 2-1/2026\nПоступило 14.01.2026\nРЕШЕНИЕ\n28 апреля 2026 года\nТогучинский районный суд");
    expect(m.decisionDate).toBe("2026-04-28");
  });

  it("the printed date of the act wins over the days it was announced or written out", () => {
    const text = [
      "Резолютивная часть решения оглашена 15 апреля 2025 года",
      "Мотивированное решение составлено 29 апреля 2025 года",
      "РЕШЕНИЕ",
      "15 апреля 2025 года город Брянск",
    ].join("\n");
    expect(findHeaderDate(text)).toBe("2025-04-15");
  });

  it("without it: a general court dates the act by its announcement, an arbitration court by its full text", () => {
    const days = "Резолютивная часть объявлена 29 октября 2025 года\nМотивированное решение изготовлено\n12 ноября 2025 года";
    expect(findHeaderDate(`РЕШЕНИЕ\n${days}\nИндустриальный районный суд г. Ижевска`)).toBe("2025-10-29");
    expect(findHeaderDate(`АРБИТРАЖНЫЙ СУД УДМУРТСКОЙ РЕСПУБЛИКИ\nРЕШЕНИЕ\n${days}`)).toBe("2025-11-12");
    expect(findHeaderDate("РЕШЕНИЕ\nРезолютивная часть оглашена 15 апреля 2026 года\nРешение изготовлено ДД.ММ.ГГГГ")).toBe("2026-04-15");
  });

  it("the subtitle of the heading does not end the header", () => {
    const text = "РЕШЕНИЕ\nпо жалобе на постановление по делу об административном правонарушении\nг. Рязань 17 апреля 2026 года";
    expect(findHeaderDate(text)).toBe("2026-04-17");
  });

  it("reads a date printed without spaces", () => {
    expect(findHeaderDate("ОПРЕДЕЛЕНИЕ\nг. Курган 23апреля2026г.")).toBe("2026-04-23");
  });

  it("an appeal that prints the court of first instance above its heading", () => {
    const m = extractDecisionMeta(
      lines(["Советский районный суд города Махачкалы", "судья Иванов И.И.", "ВЕРХОВНЫЙ СУД РЕСПУБЛИКИ ДАГЕСТАН", "АПЕЛЛЯЦИОННОЕ ОПРЕДЕЛЕНИЕ", "от 29 апреля 2026 года"]),
    );
    expect(m).toMatchObject({ court: "ВЕРХОВНЫЙ СУД РЕСПУБЛИКИ ДАГЕСТАН", courtCode: "appeal_general", decisionDate: "2026-04-29" });
    const lowerOnly = extractDecisionMeta(lines(["Советский районный суд города Махачкалы", "АПЕЛЛЯЦИОННОЕ ОПРЕДЕЛЕНИЕ"], APPEAL_QUOTE));
    expect(lowerOnly.court).toBeUndefined();
  });

  it("finds the court in a long line that goes on with the composition of the bench", () => {
    const tail = " в составе председательствующего судьи Сергеевой Л.В., с участием прокурора".padEnd(220, ".");
    const m = extractDecisionMeta(`РЕШЕНИЕ\n29 апреля 2026 года\nСергиево-Посадский городской суд Московской области${tail}`);
    expect(m).toMatchObject({ court: "Сергиево-Посадский городской суд Московской области", courtCode: "district" });
  });

  it("finds «суда … автономного округа»", () => {
    const m = extractDecisionMeta("АПЕЛЛЯЦИОННОЕ ОПРЕДЕЛЕНИЕ\n19 февраля 2026 г.\nСудебная коллегия по гражданским делам суда Ямало-Ненецкого автономного округа в составе:");
    expect(m.courtCode).toBe("appeal_general");
  });

  it("keeps a date printed as «от …» on its own line under the heading", () => {
    const m = extractDecisionMeta(
      "РЕШЕНИЕ\nИменем Российской Федерации\nот 15 февраля 2023 года г. Люберцы\nЛюберецкий городской суд Московской области в составе судьи",
    );
    expect(m).toMatchObject({ decisionDate: "2023-02-15", courtCode: "district" });
  });

  it("findHeaderDate does not take a date from the story of the claim", () => {
    const text = "РЕШЕНИЕ\nг. Тверь 05.05.2025\nЗаволжский районный суд г. Твери рассмотрел дело по иску о договоре, заключенном 3 апреля 2025 года";
    expect(findHeaderDate(text)).toBeUndefined();
  });
});

describe("a caption line «Дело № … по иску …» above the act", () => {
  const rest = ["РЕШЕНИЕ", "Именем Российской Федерации", "12 марта 2025 года город Тверь", "Заволжский районный суд г. Твери в составе судьи"];

  it.each([
    "Дело № 2-1/2025 по иску Иванова И.И. о взыскании долга по договору от 01.02.2020",
    "Гражданское дело №2-1/2025 по исковому заявлению банка о взыскании долга",
  ])("%s", (caption) => {
    for (const above of [[], ["УИД 69RS0001-01-2025-000001-01"]]) {
      const m = extractDecisionMeta(lines(above, [caption], rest));
      expect(m).toMatchObject({ caseNumber: "2-1/2025", decisionDate: "2025-03-12", courtCode: "district" });
    }
  });

  it("the story of the claim further down still ends the header", () => {
    const m = extractDecisionMeta(lines(["РЕШЕНИЕ", "Дело рассмотрено по иску о долге по расписке", "3 апреля 2020 года"]));
    expect(m.decisionDate).toBeUndefined();
  });
});

describe("court level by name", () => {
  it("tells a district court of an autonomous area from the court of the area", () => {
    for (const [name, code] of [
      ["Биробиджанский районный суд Еврейской автономной области", "district"],
      ["Сургутский городской суд Ханты-Мансийского автономного округа", "district"],
      ["Суд Ханты-Мансийского автономного округа", "appeal_general"],
      ["Суд Еврейской автономной области", "appeal_general"],
      ["Апелляционный суд города Севастополя", "appeal_general"],
      ["Девятый арбитражный апелляционный суд", "appeal_arbitration"],
      ["САНКТ-ПЕТЕРБУРГСКИЙ ГОРОДСКОЙ СУД", "appeal_general"],
      ["Судебная коллегия Севастопольского городского суда", "appeal_general"],
      ["Новомосковский городской суд Тульской области", "district"],
      ["Верховный Суд Удмуртской Республики", "appeal_general"],
      ["Верховный суд Республики Крым", "appeal_general"],
      ["Суд района имени Лазо", "district"],
    ]) {
      expect(matchCourt(name!)?.code, name).toBe(code);
    }
  });
});

describe("sidecar or page court wins over the text", () => {
  it("derives the court code and instance from the given court, not from another court named in the text", () => {
    const d = assembleDecision(
      "Дело № 33-9/2023\nЛюберецкий городской суд Московской области\nтекст",
      { caseNumber: "33-9/2023", decisionDate: "2023-04-01", court: "Верховный суд Республики Крым" },
      { externalId: "x", vendor: "files" },
    );
    expect(d).toMatchObject({ courtCode: "appeal_general", instance: "appeal" });
  });
});
