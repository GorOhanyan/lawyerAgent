import type { Metadata } from "next";
import Link from "next/link";
import {
  INSTANCE_LABELS,
  corpusOverview,
  domainsOf,
  listCourts,
  listRegions,
  searchDecisions,
  snippetParts,
  type DecisionPage,
} from "@/app/_lib/corpus";
import { nf, parseRuDate, plural, ruDate } from "@/app/_lib/format";
import { CollapsibleFilters } from "@/components/collapsible-filters";
import { getRegistry } from "@/plugins/registry";
import { linkClass } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "База решений" };

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() ?? "";

const field = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-[14px] placeholder:text-muted-foreground/80";
const label = "block space-y-1.5 text-[13px] text-secondary";

function Snippet({ text }: { text: string }) {
  return (
    <p className="font-serif text-[15px] leading-[1.6] text-secondary">
      {snippetParts(text).map((p, i) => (p.hit ? <mark key={i} className="px-0.5 text-foreground">{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </p>
  );
}

export default async function CasesPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const registry = getRegistry();
  const jurisdiction = registry.listJurisdictions()[0]?.manifest.code ?? "";
  const domains = domainsOf(jurisdiction);
  const domainNames = Object.fromEntries(domains.map((d) => [d.slug, d.name]));

  const q = one(sp.q);
  const domain = domains.some((d) => d.slug === one(sp.d)) ? one(sp.d) : "";
  const court = one(sp.court);
  const region = one(sp.region);
  const instance = INSTANCE_LABELS[one(sp.inst)] ? one(sp.inst) : "";
  const fromRaw = one(sp.from);
  const toRaw = one(sp.to);
  const from = parseRuDate(fromRaw);
  const to = parseRuDate(toRaw);
  const badDate = (fromRaw && !from) || (toRaw && !to);
  const page = Number.parseInt(one(sp.page), 10) || 1;

  let result: DecisionPage | null = null;
  let regions: string[] = [];
  let courts: string[] = [];
  let total = 0;
  try {
    const [r, rg, ct, ov] = await Promise.all([
      searchDecisions({ jurisdiction, q, domain, court, region, instance, from: from ?? undefined, to: to ?? undefined, page }),
      listRegions(jurisdiction),
      listCourts(jurisdiction),
      corpusOverview(jurisdiction),
    ]);
    [result, regions, courts, total] = [r, rg, ct, ov.total];
  } catch (e) {
    console.error("decision search failed", e);
  }

  const narrowed = Boolean(domain || court || region || instance || fromRaw || toRaw);
  const filtered = Boolean(q || narrowed);
  const keep = { q, d: domain, court, region, inst: instance, from: fromRaw, to: toRaw };
  const hrefFor = (p: number) => {
    const u = new URLSearchParams(Object.entries(keep).filter(([, v]) => v));
    if (p > 1) u.set("page", String(p));
    const s = u.toString();
    return s ? `/cases?${s}` : "/cases";
  };
  const caseHref = (id: string) => (q ? `/cases/${id}?q=${encodeURIComponent(q)}` : `/cases/${id}`);

  const filters = (
    <div className="space-y-4">
      <label className={label}>
        <span>Направление</span>
        <select name="d" defaultValue={domain} className={field}>
          <option value="">Все направления</option>
          {domains.map((d) => <option key={d.slug} value={d.slug}>{d.name}</option>)}
        </select>
      </label>
      <label className={label}>
        <span>Суд</span>
        <input name="court" defaultValue={court} list="courts" placeholder="Часть названия" className={field} />
        <datalist id="courts">{courts.map((c) => <option key={c} value={c} />)}</datalist>
      </label>
      <label className={label}>
        <span>Регион</span>
        <select name="region" defaultValue={region} className={field}>
          <option value="">Все регионы</option>
          {regions.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
      </label>
      <label className={label}>
        <span>Инстанция</span>
        <select name="inst" defaultValue={instance} className={field}>
          <option value="">Все инстанции</option>
          {Object.entries(INSTANCE_LABELS).filter(([c]) => c !== "other").map(([c, n]) => <option key={c} value={c}>{n}</option>)}
        </select>
      </label>
      <fieldset className="space-y-1.5">
        <legend className="text-[13px] text-secondary">Дата решения</legend>
        <div className="grid grid-cols-2 gap-2">
          <input name="from" defaultValue={fromRaw} placeholder="с дд.мм.гггг" inputMode="numeric" aria-label="Дата с" className={`${field} tabular-nums`} />
          <input name="to" defaultValue={toRaw} placeholder="по дд.мм.гггг" inputMode="numeric" aria-label="Дата по" className={`${field} tabular-nums`} />
        </div>
        {badDate && <p className="text-[13px] text-danger">Дата в формате дд.мм.гггг, фильтр по дате не применён</p>}
      </fieldset>
      <div className="flex items-center gap-4 pt-1">
        <button type="submit" className="h-9 rounded-lg border border-border-strong bg-surface px-4 text-[14px] font-medium transition-colors hover:bg-raised">
          Применить
        </button>
        {filtered && <Link href="/cases" className="text-[14px] text-secondary hover:text-foreground">Сбросить</Link>}
      </div>
    </div>
  );

  return (
    <main className="mx-auto max-w-[1240px] px-4 pb-24 pt-10 sm:px-8 sm:pt-14">
      <header className="mb-8 max-w-[44rem] space-y-3">
        <h1 className="font-serif text-[32px] leading-[1.15] text-foreground sm:text-[40px]">База решений</h1>
        <p className="text-[16px] leading-[1.6] text-secondary">
          {total > 0 ? `${nf(total)} ${plural(total, ["решение", "решения", "решений"])} судов общей юрисдикции. ` : ""}
          Поиск по тексту, номеру дела, суду и региону. Работает без языковой модели.
        </p>
      </header>

      <form action="/cases" method="get" role="search">
        <div className="flex gap-2">
          <label htmlFor="q" className="sr-only">Поиск по тексту решений</label>
          <input
            id="q"
            name="q"
            defaultValue={q}
            type="search"
            placeholder="Слова из текста или номер дела, например: залив кровля управляющая компания"
            className="h-12 min-w-0 flex-1 rounded-xl border border-border-strong bg-surface px-4 text-[16px] shadow-[0_1px_2px_rgb(29_28_25/0.05)] placeholder:text-muted-foreground/80"
          />
          <button type="submit" className="h-12 shrink-0 rounded-xl bg-primary px-5 text-[15px] font-medium text-primary-foreground transition-colors hover:bg-primary-hover sm:px-6">
            Найти
          </button>
        </div>
        <p className="mt-2 text-[13px] text-muted-foreground">
          Слова ищутся во всех формах. Точная фраза — в кавычках, исключить слово — минусом: <span className="whitespace-nowrap rounded bg-raised px-1.5 py-0.5 text-secondary">{'"срок исковой давности" -пропущен'}</span>
        </p>

        <div className="mt-8 grid gap-8 lg:grid-cols-[256px_minmax(0,1fr)] lg:gap-12">
          <aside>
            <CollapsibleFilters summary={narrowed ? "Фильтры заданы" : "Фильтры"} initiallyOpen={narrowed && !q}>
              {filters}
            </CollapsibleFilters>
          </aside>

          <section aria-labelledby="results" className="min-w-0">
            {!result ? (
              <p className="rounded-xl border border-border bg-surface p-5 text-[14px] text-secondary">База данных недоступна. Попробуйте позже.</p>
            ) : (
              <>
                <h2 id="results" className="mb-2 text-[14px] text-secondary">
                  {result.total === 0
                    ? "Ничего не найдено"
                    : `${filtered ? "Найдено" : "Все решения"}: ${nf(result.total)} · ${q ? "сначала наиболее подходящие" : "сначала новые"}`}
                </h2>
                {result.total === 0 && (
                  <p className="max-w-[56ch] border-t border-border pt-4 text-[14px] leading-[1.6] text-secondary">
                    Попробуйте другие слова или уберите часть фильтров. Сейчас в базе есть решения только по части направлений, их список — на{" "}
                    <Link href="/" className={linkClass}>главной</Link>.
                  </p>
                )}
                <ol className="divide-y divide-border border-t border-border">
                  {result.items.map((it) => (
                    <li key={it.id} className="py-5">
                      <article className="space-y-2">
                        <h3 className="text-[16px] font-medium leading-6">
                          <Link href={caseHref(it.id)} className="text-foreground hover:text-primary">
                            {it.court}
                          </Link>
                          {it.region && <span className="font-normal text-muted-foreground"> · {it.region}</span>}
                        </h3>
                        <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-[13px] leading-5 text-muted-foreground">
                          <span className="tabular-nums text-secondary">{ruDate(it.decision_date)}</span>
                          <span className="tabular-nums">дело № {it.case_number}</span>
                          <span>{it.doc_type ? it.doc_type[0]!.toUpperCase() + it.doc_type.slice(1) : "Решение"}, {(INSTANCE_LABELS[it.instance] ?? it.instance).toLowerCase()}</span>
                          <span>{domainNames[it.domain] ?? "Направление вне справочника"}</span>
                        </p>
                        {it.snippet && <Snippet text={it.snippet} />}
                      </article>
                    </li>
                  ))}
                </ol>
                {result.pages > 1 && (
                  <nav aria-label="Страницы" className="mt-6 flex items-center justify-between border-t border-border pt-5 text-[14px]">
                    {result.page > 1 ? <Link href={hrefFor(result.page - 1)} className={linkClass}>Предыдущие</Link> : <span />}
                    <span className="tabular-nums text-muted-foreground">
                      Страница {result.page} из {result.pages}
                    </span>
                    {result.page < result.pages ? <Link href={hrefFor(result.page + 1)} className={linkClass}>Следующие</Link> : <span />}
                  </nav>
                )}
              </>
            )}
          </section>
        </div>
      </form>
    </main>
  );
}
