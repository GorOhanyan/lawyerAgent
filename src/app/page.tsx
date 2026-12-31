import { corpusOverview, llmConfigured } from "@/app/_lib/corpus";
import { Assistant } from "@/components/assistant";
import { getRegistry } from "@/plugins/registry";

export const dynamic = "force-dynamic";

/** Example questions per domain; only domains that have decisions in the base are offered. */
const EXAMPLES: { domain: string; text: string }[] = [
  { domain: "civil/land", text: "Судебная практика по установлению границ земельных участков при увеличении площади более чем на 10%" },
  { domain: "civil/housing", text: "Взыщут ли с управляющей компании ущерб от залива квартиры с кровли, если она ссылается на вину собственника?" },
  { domain: "civil/consumer", text: "Снижают ли суды неустойку и штраф по ст. 333 ГК РФ, если продавец просрочил возврат денег за товар?" },
  { domain: "civil/labor", text: "Восстанавливают ли на работе, если работодатель не предложил при сокращении все вакансии?" },
];

/** Main screen: the quick chat assistant. The multi-minute report with outcome shares lives at /detailed. */
export default async function HomePage() {
  const registry = getRegistry();
  const jurisdiction = registry.listJurisdictions()[0]?.manifest.code ?? "ru";
  let filled = new Set<string>();
  let order: string[] = [];
  try {
    const overview = await corpusOverview(jurisdiction);
    order = overview.domains.map((d) => d.slug);
    filled = new Set(overview.domains.filter((d) => d.decisions > 0).map((d) => d.slug));
  } catch (e) {
    console.error("corpus overview failed", e);
  }
  const domains = registry
    .listDomains()
    .filter((d) => !d.jurisdictions?.length || d.jurisdictions.includes(jurisdiction))
    .filter((d) => filled.size === 0 || filled.has(d.slug))
    .map((d) => ({ slug: d.slug, name: d.name }))
    .sort((a, b) => (order.indexOf(a.slug) + 1 || 99) - (order.indexOf(b.slug) + 1 || 99));
  const known = new Set(domains.map((d) => d.slug));
  return (
    <Assistant
      options={{ jurisdiction, domains, examples: EXAMPLES.filter((e) => known.has(e.domain)), llmReady: llmConfigured() }}
    />
  );
}
