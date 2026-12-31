import Link from "next/link";
import { corpusOverview, listRegions, llmConfigured, type CorpusOverview } from "@/app/_lib/corpus";
import { Chat, type ChatOptions } from "@/components/chat";
import { CorpusSummary, LlmNotice } from "@/components/corpus-summary";
import { getRegistry } from "@/plugins/registry";

import type { Metadata } from "next";
import { linkClass } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Подробная справка" };

/** Example questions per domain; only domains that have decisions in the base are offered. */
const EXAMPLES: { domain: string; text: string }[] = [
  { domain: "civil/housing", text: "Взыщут ли с управляющей компании ущерб от залива квартиры с кровли, если она ссылается на вину собственника?" },
  { domain: "civil/land", text: "Можно ли уточнить границы участка, если площадь увеличивается более чем на 10%?" },
  { domain: "civil/consumer", text: "Снижают ли суды неустойку и штраф по ст. 333 ГК РФ, если продавец просрочил возврат денег за товар?" },
  { domain: "civil/labor", text: "Восстанавливают ли на работе, если работодатель не предложил при сокращении все вакансии?" },
  { domain: "civil/family", text: "Как суды определяют место жительства ребёнка, если оба родителя претендуют на это?" },
  { domain: "civil/inheritance", text: "Восстанавливают ли срок принятия наследства, если наследник не знал о смерти наследодателя?" },
];

export default async function DetailedPage() {
  const registry = getRegistry();
  const jurisdictions = registry.listJurisdictions().map((j) => ({ code: j.manifest.code, name: j.manifest.name }));
  const jurisdiction = jurisdictions[0]?.code ?? "";
  let overview: CorpusOverview | null = null;
  let regions: string[] = [];
  try {
    [overview, regions] = await Promise.all([corpusOverview(jurisdiction), listRegions(jurisdiction)]);
  } catch (e) {
    console.error("corpus overview failed", e);
  }
  const filled = new Set(overview?.domains.filter((d) => d.decisions > 0).map((d) => d.slug) ?? []);
  const registered = new Set(registry.listDomains().map((d) => d.slug));
  const examples = EXAMPLES.filter((e) => registered.has(e.domain) && (filled.size === 0 || filled.has(e.domain))).slice(0, 4);
  const firstYear = overview?.from ? Number(overview.from.slice(0, 4)) : null;
  const lastYear = overview?.to ? Number(overview.to.slice(0, 4)) : null;
  const years = firstYear && lastYear ? Array.from({ length: lastYear - firstYear + 1 }, (_, i) => lastYear - i) : [];
  const llmReady = llmConfigured();

  const options: ChatOptions = {
    jurisdictions,
    // domains with decisions first, in the order of the overview
    domains: registry
      .listDomains()
      .map((d) => ({ slug: d.slug, name: d.name, jurisdictions: d.jurisdictions ?? [] }))
      .sort((a, b) => {
        const ia = overview?.domains.findIndex((d) => d.slug === a.slug) ?? -1;
        const ib = overview?.domains.findIndex((d) => d.slug === b.slug) ?? -1;
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      }),
    regions,
    years,
    llmReady,
    examples,
  };
  return (
    <main className="mx-auto max-w-[1240px] px-4 pb-24 pt-10 sm:px-8 sm:pt-14">
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_336px] lg:gap-14">
        <div className="min-w-0 space-y-8">
          <header className="max-w-[44rem] space-y-3">
            <h1 className="font-serif text-[32px] leading-[1.15] text-foreground sm:text-[40px]">Подробная справка</h1>
            <p className="text-[16px] leading-[1.6] text-secondary sm:text-[17px]">
              Опишите спор. Система подберёт решения из базы, посчитает доли исходов по сценариям и приведёт дословные цитаты со ссылками на тексты. Строится в фоне несколько минут; для быстрого ответа используйте{" "}
              <Link href="/" className={linkClass}>чат</Link>.
            </p>
          </header>
          {!llmReady && <LlmNotice />}
          <Chat options={options} />
        </div>
        <aside className="lg:pt-2">
          <div className="lg:sticky lg:top-20">
            <CorpusSummary overview={overview} />
          </div>
        </aside>
      </div>
    </main>
  );
}
