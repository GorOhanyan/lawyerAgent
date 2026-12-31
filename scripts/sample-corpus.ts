/**
 * Synthetic corpus for `pnpm ingest:sample` (no network, no LLM): 50 court decisions in 3 civil domains
 * and one act in two editions, written as plain files that the "files" / "consultant" adapters read.
 * Everything is invented: courts, parties, numbers; every court name carries SAMPLE_COURT_NOTE so that
 * the decisions are recognisable in the interface. Contains the interesting linking cases on purpose:
 * three instances of one dispute, two instances of two more, and one case number used by two different courts.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { syntheticActLines, toHtml } from "@/jurisdictions/ru/legislation/testing";

export const SAMPLE_JURISDICTION = "ru";

interface Doc {
  caseNumber: string;
  court: string;
  instance: "first" | "appeal" | "cassation";
  date: string;
  region: string;
  related?: string[];
  title: string;
  body: string;
}

/** Ends every court name of the corpus. */
const SAMPLE_COURT_NOTE = " (учебный пример)";

const COURTS = [
  { name: `Люберецкий городской суд Московской области${SAMPLE_COURT_NOTE}`, region: "Московская область" },
  { name: `Тверской районный суд г. Москвы${SAMPLE_COURT_NOTE}`, region: "г. Москва" },
  { name: `Центральный районный суд г. Новосибирска${SAMPLE_COURT_NOTE}`, region: "Новосибирская область" },
  { name: `Советский районный суд г. Казани${SAMPLE_COURT_NOTE}`, region: "Республика Татарстан" },
  { name: `Ленинский районный суд г. Екатеринбурга${SAMPLE_COURT_NOTE}`, region: "Свердловская область" },
];
const APPEAL = { name: `Московский областной суд${SAMPLE_COURT_NOTE}`, region: "Московская область" };
const CASSATION = { name: `Первый кассационный суд общей юрисдикции${SAMPLE_COURT_NOTE}`, region: "Московская область" };

interface DomainSpec {
  slug: string;
  dir: string;
  /** Standalone first-instance decisions. */
  single: number;
  /** [claim, ruling] pairs cycled over the decisions. */
  claims: [string, string][];
  /** Extra multi-instance disputes: instances of each (first, appeal, cassation prefix). */
  disputes: number[];
}

const DOMAINS: DomainSpec[] = [
  {
    slug: "civil/land",
    dir: "civil-land",
    single: 15,
    claims: [
      ["об установлении границ земельного участка при увеличении площади более чем на 10 процентов", "иск удовлетворить"],
      ["об исправлении реестровой ошибки в сведениях о границах участка", "иск удовлетворить частично"],
      ["об устранении препятствий в пользовании земельным участком и сносе забора", "в удовлетворении иска отказать"],
      ["об установлении сервитута для прохода и проезда", "иск удовлетворить"],
      ["о признании результатов межевания недействительными", "в удовлетворении иска отказать"],
    ],
    disputes: [3],
  },
  {
    slug: "civil/housing",
    dir: "civil-housing",
    single: 13,
    claims: [
      ["о признании ответчика утратившим право пользования жилым помещением", "иск удовлетворить"],
      ["о выселении без предоставления другого жилого помещения", "в удовлетворении иска отказать"],
      ["о взыскании задолженности по оплате жилищно-коммунальных услуг", "иск удовлетворить частично"],
      ["о понуждении к заключению договора социального найма", "иск удовлетворить"],
    ],
    disputes: [2],
  },
  {
    slug: "civil/consumer",
    dir: "civil-consumer",
    single: 13,
    claims: [
      ["о защите прав потребителя и взыскании неустойки за просрочку передачи товара", "иск удовлетворить частично"],
      ["о возврате денежных средств за товар ненадлежащего качества", "иск удовлетворить"],
      ["о взыскании штрафа и компенсации морального вреда по Закону о защите прав потребителей", "иск удовлетворить частично"],
      ["о расторжении договора оказания услуг и возврате предоплаты", "в удовлетворении иска отказать"],
    ],
    disputes: [2],
  },
];

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

function text(d: Doc, claim: string, ruling: string, n: number): string {
  const verb = d.instance === "first" ? "РЕШИЛ" : "ОПРЕДЕЛИЛ";
  return [
    d.title,
    d.court,
    `Дело N ${d.caseNumber}`,
    d.date.split("-").reverse().join("."),
    // a higher act names the court it reviews: the linker does not join two courts on a number alone
    ...(d.related ? [`Обжалуется решение по делу N ${d.related[0]}: ${COURTS[0]!.name}.`] : []),
    `Суд, рассмотрев в открытом судебном заседании гражданское дело по иску гражданина Иванова И.${String.fromCharCode(1040 + (n % 26))}. ${claim},`,
    `установил: истец обратился в суд ${claim}. Ответчик возражал; по делу N ${d.caseNumber} (материалы № ${1000 + n}) исследованы письменные доказательства.`,
    `Суд пришёл к выводу, что обстоятельства дела ${100 + n} подтверждены. ${verb}: ${ruling}.`,
  ].join("\n");
}

/** All 50 documents, in a deterministic order. */
function buildDocs(): Map<string, Doc[]> {
  const out = new Map<string, Doc[]>();
  let seq = 0;
  let num = 1000;
  for (const spec of DOMAINS) {
    const docs: Doc[] = [];
    const add = (d: Omit<Doc, "body" | "title"> & { title?: string }, claim: [string, string]) => {
      seq++;
      const title = d.title ?? (d.instance === "first" ? "РЕШЕНИЕ" : d.instance === "appeal" ? "АПЕЛЛЯЦИОННОЕ ОПРЕДЕЛЕНИЕ" : "КАССАЦИОННОЕ ОПРЕДЕЛЕНИЕ");
      docs.push({ ...d, title, body: text({ ...d, title, body: "" }, claim[0], claim[1], seq) });
    };
    const claim = (i: number) => spec.claims[i % spec.claims.length]!;
    for (let i = 0; i < spec.single; i++) {
      const c = COURTS[i % COURTS.length]!;
      add({ caseNumber: `2-${++num}/${2021 + (i % 3)}`, court: c.name, instance: "first", date: `${2021 + (i % 3)}-${pad(1 + (i % 12))}-${pad(5 + (i % 20))}`, region: c.region }, claim(i));
    }
    for (const instances of spec.disputes) {
      const first = `2-${++num}/2022`;
      const c = COURTS[0]!;
      add({ caseNumber: first, court: c.name, instance: "first", date: "2022-03-14", region: c.region }, claim(0));
      add({ caseNumber: `33-${++num}/2022`, court: APPEAL.name, instance: "appeal", date: "2022-08-22", region: APPEAL.region, related: [first] }, claim(0));
      if (instances === 3) add({ caseNumber: `88-${++num}/2023`, court: CASSATION.name, instance: "cassation", date: "2023-02-09", region: CASSATION.region, related: [first] }, claim(0));
    }
    out.set(spec.slug, docs);
  }
  // one case number used by two different courts in the same year: must stay two disputes
  const land = out.get("civil/land")!;
  const shared = "2-1500/2022";
  const claimLand = DOMAINS[0]!.claims[2]!;
  for (const [i, c] of [COURTS[2]!, COURTS[3]!].entries()) {
    seq++;
    const d = { caseNumber: shared, court: c.name, instance: "first" as const, date: `2022-0${4 + i}-12`, region: c.region, title: "РЕШЕНИЕ" };
    land.push({ ...d, body: text({ ...d, body: "" }, claimLand[0], claimLand[1], seq) });
  }
  return out;
}

export interface SampleCorpus {
  /** domain slug -> folder with its decisions (+ .meta.json sidecars). */
  practice: Record<string, string>;
  /** Folder with the two editions of the act. */
  legislation: string;
  decisions: number;
}

/** Writes the corpus under `root` (created if missing). */
export async function writeSampleCorpus(root: string): Promise<SampleCorpus> {
  const practice: Record<string, string> = {};
  let decisions = 0;
  for (const [slug, docs] of buildDocs()) {
    const spec = DOMAINS.find((d) => d.slug === slug)!;
    const dir = join(root, "practice", spec.dir);
    await mkdir(dir, { recursive: true });
    practice[slug] = dir;
    for (const [i, d] of docs.entries()) {
      const file = join(dir, `${pad(i + 1, 3)}.txt`);
      await writeFile(file, d.body, "utf8");
      await writeFile(
        `${file}.meta.json`,
        JSON.stringify({
          caseNumber: d.caseNumber,
          court: d.court,
          instance: d.instance,
          decisionDate: d.date,
          region: d.region,
          docType: d.instance === "first" ? "решение" : "определение",
          ...(d.related ? { relatedCaseNumbers: d.related } : {}),
        }),
        "utf8",
      );
      decisions++;
    }
  }
  const legislation = join(root, "legislation");
  await mkdir(legislation, { recursive: true });
  await writeFile(join(legislation, "218-fz@2019-12-30.html"), toHtml(syntheticActLines({ editedAt: "30.12.2019", item2: "старая формулировка;" })));
  await writeFile(join(legislation, "218-fz@2021-12-30.html"), toHtml(syntheticActLines({ editedAt: "30.12.2021", item2: "новая формулировка;" })));
  return { practice, legislation, decisions };
}
