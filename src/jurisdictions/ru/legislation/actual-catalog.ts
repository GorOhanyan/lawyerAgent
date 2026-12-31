/**
 * Acts to load from actual.pravo.gov.ru: the norms that the taxonomy.yaml / prompts of the civil domains cite
 * (collected from src/domains/civil/<slug>/{taxonomy.yaml,prompts/index.ts}).
 *
 * `externalId` is what resolveProvision() takes ("ГК РФ"); `number` / `shortTitle` are what the extractor matches
 * citations against ("Закона № 218-ФЗ", "ст. 333 ГК РФ"). An act with several `docs` is ONE act in our database
 * (ГК РФ is four documents with a continuous article numbering; the paths never collide).
 * Numbers are written as the portal prints them (Roman "I" in "2300-I").
 */
export interface CatalogDoc {
  /** Official number as printed by the portal, e.g. "51-ФЗ", "2300-I". */
  number: string;
  /** ISO adoption date: several documents share a number, the date makes the choice unique. */
  date: string;
  /** Search only among the main act kinds (the portal hides old "Закон РФ" acts unless this is on). */
  restrictKinds?: boolean;
}

export interface CatalogAct {
  externalId: string;
  kind: "code" | "law";
  title: string;
  shortTitle: string;
  /** Number as decisions cite it (what findAct() matches); for multi-part acts the first part. */
  number: string;
  adoptedAt: string;
  docs: CatalogDoc[];
  /** Domains whose taxonomy / prompts cite the act (informational, goes to acts.metadata). */
  citedBy: string[];
}

export const ACTUAL_CATALOG: CatalogAct[] = [
  {
    externalId: "ГК РФ", kind: "code", title: "Гражданский кодекс Российской Федерации", shortTitle: "ГК РФ",
    number: "51-ФЗ", adoptedAt: "1994-11-30", citedBy: ["consumer", "contracts", "family", "housing", "inheritance", "labor", "land"],
    docs: [
      { number: "51-ФЗ", date: "1994-11-30" }, // часть первая
      { number: "14-ФЗ", date: "1996-01-26" }, // часть вторая
      { number: "146-ФЗ", date: "2001-11-26" }, // часть третья
      { number: "230-ФЗ", date: "2006-12-18" }, // часть четвертая
    ],
  },
  { externalId: "ЖК РФ", kind: "code", title: "Жилищный кодекс Российской Федерации", shortTitle: "ЖК РФ", number: "188-ФЗ", adoptedAt: "2004-12-29", citedBy: ["housing"], docs: [{ number: "188-ФЗ", date: "2004-12-29" }] },
  { externalId: "ЗК РФ", kind: "code", title: "Земельный кодекс Российской Федерации", shortTitle: "ЗК РФ", number: "136-ФЗ", adoptedAt: "2001-10-25", citedBy: ["land"], docs: [{ number: "136-ФЗ", date: "2001-10-25" }] },
  { externalId: "СК РФ", kind: "code", title: "Семейный кодекс Российской Федерации", shortTitle: "СК РФ", number: "223-ФЗ", adoptedAt: "1995-12-29", citedBy: ["family"], docs: [{ number: "223-ФЗ", date: "1995-12-29" }] },
  { externalId: "ТК РФ", kind: "code", title: "Трудовой кодекс Российской Федерации", shortTitle: "ТК РФ", number: "197-ФЗ", adoptedAt: "2001-12-30", citedBy: ["labor"], docs: [{ number: "197-ФЗ", date: "2001-12-30" }] },
  { externalId: "ГПК РФ", kind: "code", title: "Гражданский процессуальный кодекс Российской Федерации", shortTitle: "ГПК РФ", number: "138-ФЗ", adoptedAt: "2002-11-14", citedBy: ["consumer", "contracts", "family", "housing", "inheritance", "labor", "land"], docs: [{ number: "138-ФЗ", date: "2002-11-14" }] },
  { externalId: "2300-1", kind: "law", title: "О защите прав потребителей", shortTitle: "Закон о защите прав потребителей", number: "2300-1", adoptedAt: "1992-02-07", citedBy: ["consumer"], docs: [{ number: "2300-I", date: "1992-02-07", restrictKinds: true }] },
  { externalId: "218-ФЗ", kind: "law", title: "О государственной регистрации недвижимости", shortTitle: "Закон о регистрации недвижимости", number: "218-ФЗ", adoptedAt: "2015-07-13", citedBy: ["land", "housing", "inheritance"], docs: [{ number: "218-ФЗ", date: "2015-07-13" }] },
  { externalId: "353-ФЗ", kind: "law", title: "О потребительском кредите (займе)", shortTitle: "Закон о потребительском кредите", number: "353-ФЗ", adoptedAt: "2013-12-21", citedBy: ["consumer", "contracts"], docs: [{ number: "353-ФЗ", date: "2013-12-21" }] },
  { externalId: "256-ФЗ", kind: "law", title: "О дополнительных мерах государственной поддержки семей, имеющих детей", shortTitle: "Закон о материнском капитале", number: "256-ФЗ", adoptedAt: "2006-12-29", citedBy: ["family", "housing"], docs: [{ number: "256-ФЗ", date: "2006-12-29" }] },
  { externalId: "237-ФЗ", kind: "law", title: "О государственной кадастровой оценке", shortTitle: "Закон о кадастровой оценке", number: "237-ФЗ", adoptedAt: "2016-07-03", citedBy: ["land"], docs: [{ number: "237-ФЗ", date: "2016-07-03" }] },
  { externalId: "214-ФЗ", kind: "law", title: "Об участии в долевом строительстве многоквартирных домов и иных объектов недвижимости и о внесении изменений в некоторые законодательные акты Российской Федерации", shortTitle: "Закон об участии в долевом строительстве", number: "214-ФЗ", adoptedAt: "2004-12-30", citedBy: ["consumer", "housing"], docs: [{ number: "214-ФЗ", date: "2004-12-30" }] },
  { externalId: "102-ФЗ", kind: "law", title: "Об ипотеке (залоге недвижимости)", shortTitle: "Закон об ипотеке", number: "102-ФЗ", adoptedAt: "1998-07-16", citedBy: ["contracts"], docs: [{ number: "102-ФЗ", date: "1998-07-16" }] },
  { externalId: "400-ФЗ", kind: "law", title: "О страховых пенсиях", shortTitle: "Закон о страховых пенсиях", number: "400-ФЗ", adoptedAt: "2013-12-28", citedBy: ["labor"], docs: [{ number: "400-ФЗ", date: "2013-12-28" }] },
  { externalId: "255-ФЗ", kind: "law", title: "Об обязательном социальном страховании на случай временной нетрудоспособности и в связи с материнством", shortTitle: "Закон об обязательном социальном страховании", number: "255-ФЗ", adoptedAt: "2006-12-29", citedBy: ["labor"], docs: [{ number: "255-ФЗ", date: "2006-12-29" }] },
  { externalId: "229-ФЗ", kind: "law", title: "Об исполнительном производстве", shortTitle: "Закон об исполнительном производстве", number: "229-ФЗ", adoptedAt: "2007-10-02", citedBy: ["family", "contracts"], docs: [{ number: "229-ФЗ", date: "2007-10-02" }] },
  { externalId: "189-ФЗ", kind: "law", title: "О введении в действие Жилищного кодекса Российской Федерации", shortTitle: "Закон о введении в действие ЖК РФ", number: "189-ФЗ", adoptedAt: "2004-12-29", citedBy: ["housing"], docs: [{ number: "189-ФЗ", date: "2004-12-29" }] },
  { externalId: "161-ФЗ", kind: "law", title: "О национальной платежной системе", shortTitle: "Закон о национальной платёжной системе", number: "161-ФЗ", adoptedAt: "2011-06-27", citedBy: ["consumer"], docs: [{ number: "161-ФЗ", date: "2011-06-27" }] },
  { externalId: "137-ФЗ", kind: "law", title: "О введении в действие Земельного кодекса Российской Федерации", shortTitle: "Закон о введении в действие ЗК РФ", number: "137-ФЗ", adoptedAt: "2001-10-25", citedBy: ["land"], docs: [{ number: "137-ФЗ", date: "2001-10-25" }] },
  { externalId: "40-ФЗ", kind: "law", title: "Об обязательном страховании гражданской ответственности владельцев транспортных средств", shortTitle: "Закон об ОСАГО", number: "40-ФЗ", adoptedAt: "2002-04-25", citedBy: ["consumer"], docs: [{ number: "40-ФЗ", date: "2002-04-25" }] },
  { externalId: "123-ФЗ", kind: "law", title: "Об уполномоченном по правам потребителей финансовых услуг", shortTitle: "Закон о финансовом уполномоченном", number: "123-ФЗ", adoptedAt: "2018-06-04", citedBy: ["consumer"], docs: [{ number: "123-ФЗ", date: "2018-06-04" }] },
  { externalId: "127-ФЗ", kind: "law", title: "О несостоятельности (банкротстве)", shortTitle: "Закон о банкротстве", number: "127-ФЗ", adoptedAt: "2002-10-26", citedBy: ["contracts", "consumer"], docs: [{ number: "127-ФЗ", date: "2002-10-26" }] },
  { externalId: "132-ФЗ", kind: "law", title: "Об основах туристской деятельности в Российской Федерации", shortTitle: "Закон об основах туристской деятельности", number: "132-ФЗ", adoptedAt: "1996-11-24", citedBy: ["consumer"], docs: [{ number: "132-ФЗ", date: "1996-11-24" }] },
  { externalId: "221-ФЗ", kind: "law", title: "О кадастровой деятельности", shortTitle: "Закон о кадастровой деятельности", number: "221-ФЗ", adoptedAt: "2007-07-24", citedBy: ["land"], docs: [{ number: "221-ФЗ", date: "2007-07-24" }] },
  { externalId: "306-ФЗ", kind: "law", title: "О денежном довольствии военнослужащих и предоставлении им отдельных выплат", shortTitle: "Закон о денежном довольствии военнослужащих", number: "306-ФЗ", adoptedAt: "2011-11-07", citedBy: ["family"], docs: [{ number: "306-ФЗ", date: "2011-11-07" }] },
];

/**
 * Citations of the taxonomies / prompts that are NOT loaded, with the reason (reported by `pnpm legislation:verify`).
 */
export const NOT_LOADED: Array<{ ref: string; reason: string }> = [
  { ref: "Закон РФ № 1541-1 «О приватизации жилищного фонда в РФ» (housing)", reason: "на портале actual.pravo.gov.ru акта нет: поиск по номеру (1541-1, 1541-I) и по названию с фильтром видов и без него ничего не находит" },
  { ref: "Закон № 52-ФЗ (family)", reason: "номер без даты неоднозначен: на портале пять актов с № 52-ФЗ (1994, 1995, 1998, 1999, 2014), по контексту нельзя выбрать один" },
  { ref: "КоАП РФ (ст. 5.35.1, family)", reason: "кодекс об административных правонарушениях вне цивильных направлений проекта; крупный кодекс с сотнями редакций" },
  { ref: "УК РФ (ст. 157, family)", reason: "уголовное право вне направлений проекта" },
  { ref: "Постановления Пленума ВС РФ (ПП ВС № 2, 52, 15, 33 …)", reason: "не законодательство: источник vsrf.ru, отдельная задача" },
];
