import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { loadCase } from "@/app/_lib/cases";
import { INSTANCE_LABELS, caseGroupMembers } from "@/app/_lib/corpus";
import { ruDate, ruDateLong } from "@/app/_lib/format";
import { DecisionText } from "@/components/decision-text";
import { getRegistry } from "@/plugins/registry";
import { webUrl } from "@/lib/links";
import { linkClass } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Решение" };

const LABEL_STATUS: Record<string, string> = {
  pending: "исход ещё не размечен",
  agreed: "модели согласны в исходе",
  disputed: "исход спорный, ждёт проверки юристом",
  human_verified: "исход подтверждён юристом",
  rejected: "исключено из статистики: не решение по существу",
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const hostOf = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** Decision text as a document, with the cited fragment (?o=offset&l=length) highlighted. */
export default async function CasePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ o?: string; l?: string; q?: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();
  const c = await loadCase(id);
  if (!c) notFound();
  const { decision: d, card } = c;
  const sp = await searchParams;
  const o = Number(sp.o);
  const l = Number(sp.l);
  const hasMark = Number.isInteger(o) && Number.isInteger(l) && o >= 0 && l > 0 && o + l <= d.text.length;
  const group = await caseGroupMembers(d);

  const registry = getRegistry();
  let domainName = "Направление вне справочника";
  let outcomeLabel: string | null = null;
  try {
    const dom = registry.domain(d.domain);
    domainName = dom.name;
    const code = card?.outcome;
    if (code) outcomeLabel = dom.outcomes.outcomes.find((x) => x.code === code)?.label ?? null;
  } catch {
    /* domain plugin removed: show the decision without domain labels */
  }
  const sourceUrl = webUrl(d.url);
  const docType = cap(d.docType ?? "решение");
  const summary = typeof card?.data.summary === "string" ? card.data.summary : null;
  const backToSearch = sp.q ? `/cases?q=${encodeURIComponent(sp.q)}` : `/cases?d=${encodeURIComponent(d.domain)}`;

  const meta: [string, React.ReactNode][] = [
    ["Суд", d.court],
    ["Регион", d.region ?? "не указан"],
    ["Инстанция", INSTANCE_LABELS[d.instance] ?? d.instance],
    ["Вид акта", docType],
    ["Дата", <span key="d" className="tabular-nums">{ruDate(d.decisionDate)}</span>],
    ["Номер дела", <span key="n" className="tabular-nums">{d.caseNumber}</span>],
    ["Направление", domainName],
  ];

  return (
    <main className="mx-auto max-w-[1240px] px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
      <nav aria-label="Навигация" className="no-print mb-6 flex flex-wrap items-center gap-2 text-[14px] text-muted-foreground">
        <Link href="/cases" className="hover:text-foreground">База решений</Link>
        <span aria-hidden>/</span>
        <Link href={backToSearch} className="hover:text-foreground">{sp.q ? "Результаты поиска" : domainName}</Link>
      </nav>

      <header className="mb-8 max-w-[52rem] space-y-2">
        <h1 className="font-serif text-[28px] leading-[1.2] text-foreground sm:text-[34px]">
          {docType} по делу <span className="whitespace-nowrap tabular-nums">№ {d.caseNumber}</span>
        </h1>
        <p className="text-[16px] text-secondary">
          {d.court}, {ruDateLong(d.decisionDate)}
        </p>
      </header>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_304px] lg:gap-12">
        <div className="min-w-0 space-y-4 lg:order-1">
          {hasMark && (
            <p className="no-print rounded-lg bg-highlight/50 px-4 py-3 text-[14px] text-foreground">
              Цитата из справки подсвечена в тексте. <a href="#quote" className={linkClass}>Перейти к цитате</a>
            </p>
          )}
          <article className="print-plain rounded-xl border border-border bg-surface px-5 py-8 sm:px-12 sm:py-12">
            <div className="prose-doc mx-auto max-w-[68ch] space-y-3 break-words text-[16px] sm:text-[17px]">
              <DecisionText text={d.text} markFrom={hasMark ? o : undefined} markTo={hasMark ? o + l : undefined} />
            </div>
          </article>
        </div>

        <aside className="order-first space-y-6 lg:order-2">
          <div className="lg:sticky lg:top-20 lg:space-y-6">
            <section aria-labelledby="meta" className="rounded-xl border border-border bg-surface p-5">
              <h2 id="meta" className="mb-3 text-[14px] font-medium">Реквизиты</h2>
              <dl className="space-y-2.5 text-[14px] leading-5">
                {meta.map(([k, v]) => (
                  <div key={k} className="grid grid-cols-[6.5rem_1fr] gap-3">
                    <dt className="text-muted-foreground">{k}</dt>
                    <dd className="text-foreground">{v}</dd>
                  </div>
                ))}
              </dl>
              {sourceUrl && (
                <a href={sourceUrl} target="_blank" rel="noreferrer noopener" className={`mt-4 inline-block text-[14px] ${linkClass}`}>
                  Открыть на {hostOf(sourceUrl)}
                </a>
              )}
            </section>

            {card && (
              <section aria-labelledby="card" className="mt-6 rounded-xl border border-border bg-surface p-5 lg:mt-0">
                <h2 id="card" className="mb-3 text-[14px] font-medium">Карточка дела</h2>
                {summary && <p className="text-[14px] leading-[1.55] text-secondary">{summary}</p>}
                <p className="mt-3 text-[14px]">
                  <span className="text-muted-foreground">Исход: </span>
                  {outcomeLabel ?? "не определён"}
                </p>
                <p className="mt-1 text-[13px] text-muted-foreground">{LABEL_STATUS[card.labelStatus] ?? ""}</p>
              </section>
            )}

            <section aria-labelledby="group" className="mt-6 rounded-xl border border-border bg-surface p-5 lg:mt-0">
              <h2 id="group" className="mb-3 text-[14px] font-medium">Другие инстанции этого спора</h2>
              {group.length === 0 ? (
                <p className="text-[14px] leading-5 text-muted-foreground">В базе нет других актов по этому спору.</p>
              ) : (
                <ol className="space-y-3">
                  {group.map((g) => (
                    <li key={g.id} className="text-[14px] leading-5">
                      <Link href={`/cases/${g.id}`} className="text-foreground hover:text-primary">
                        {INSTANCE_LABELS[g.instance] ?? g.instance}: {g.doc_type ?? "решение"}
                      </Link>
                      <span className="block text-[13px] text-muted-foreground">
                        {g.court}, <span className="tabular-nums">{ruDate(g.decision_date)}</span>
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        </aside>
      </div>
    </main>
  );
}
