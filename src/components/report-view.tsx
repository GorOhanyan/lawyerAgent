import Link from "next/link";
import { describeSource, splitNarrative } from "@/app/_lib/markdown";
import { nf, periodText, plural, ruDate } from "@/app/_lib/format";
import { RichText } from "@/components/rich-text";
import { pct, pctRange } from "@/core/analytics/format";
import { linkClaims, selectReportExamples, selectScenarioEntries } from "@/core/synthesis/format";
import type { CaseExample, OutcomeShare, Report, Scenario, SourceRef } from "@/core/types";
import { webUrl } from "@/lib/links";
import { linkClass } from "@/lib/utils";

export interface ReportViewData {
  report: Report;
  text: string | null;
  status: string;
  outcome_labels?: Record<string, string>;
  report_id?: string;
  verification?: Record<string, unknown> | null;
}

const INSTANCE_NAMES: Record<string, string> = {
  first: "первая",
  appeal: "апелляция",
  cassation: "кассация",
  supervisory: "надзор",
  supreme: "Верховный суд",
  other: "иные",
};

const cases = (n: number) => `${nf(n)} ${plural(n, ["дело", "дела", "дел"])}`;

function SectionTitle({ id, children, note }: { id: string; children: React.ReactNode; note?: React.ReactNode }) {
  return (
    <header className="mb-4">
      <h2 id={id} className="scroll-mt-20 text-[20px] font-medium leading-7 text-foreground">{children}</h2>
      {note && <p className="mt-1 max-w-[64ch] text-[13px] leading-5 text-muted-foreground">{note}</p>}
    </header>
  );
}

function AuditDetails({ verification }: { verification: Record<string, unknown> }) {
  const critic = verification.critic as { issues?: { check?: string; severity?: string; comment?: string; model?: string }[] } | undefined;
  const issues = critic?.issues ?? [];
  return (
    <details className="rounded-lg border border-border bg-surface px-4 py-3 text-[13px] leading-5 text-secondary">
      <summary className="cursor-pointer font-medium text-foreground">Аудит автоматической проверки</summary>
      {issues.length === 0 ? (
        <p className="mt-3">Подробности доступны в поле verification отчёта.</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {issues.map((issue, index) => (
            <li key={index}><span className="text-foreground">{issue.check ?? "проверка"}</span>{issue.severity ? ` (${issue.severity})` : ""}: {issue.comment ?? "Замечание без описания"}{issue.model ? ` — ${issue.model}` : ""}</li>
          ))}
        </ul>
      )}
    </details>
  );
}

/**
 * One outcome: bar = share, the whisker under it = Wilson 95% interval. Numbers are printed next to the bar,
 * so the chart never carries information on its own.
 */
function OutcomeRow({ o, label, total }: { o: OutcomeShare; label: string; total: number }) {
  const desc = `${label}: ${pct(o.share)}, ${o.n} из ${total}, 95% ДИ ${pctRange(o.ci_low, o.ci_high)}`;
  return (
    <li className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(9rem,14rem)_1fr_auto] sm:items-center" title={desc}>
      <span className="text-[14px] leading-5 text-foreground">{label}</span>
      <span className="relative block h-5" role="img" aria-label={desc}>
        <span className="absolute inset-x-0 top-0 h-2.5 rounded-[3px] bg-raised" />
        <span className="absolute left-0 top-0 h-2.5 rounded-[3px] bg-primary" style={{ width: `${Math.max(o.share * 100, 0.6)}%` }} />
        <span
          className="absolute top-[15px] h-px bg-foreground/55"
          style={{ left: `${o.ci_low * 100}%`, width: `${Math.max(o.ci_high - o.ci_low, 0.004) * 100}%` }}
        >
          <span className="absolute -top-[3px] left-0 h-[7px] w-px bg-foreground/55" />
          <span className="absolute -top-[3px] right-0 h-[7px] w-px bg-foreground/55" />
        </span>
      </span>
      <span className="flex items-baseline gap-2 whitespace-nowrap tabular-nums sm:min-w-[12.5rem] sm:justify-end">
        <span className="text-[15px] font-medium text-foreground">{pct(o.share)}</span>
        <span className="text-[13px] text-muted-foreground">
          {o.n} из {total} · ДИ {pctRange(o.ci_low, o.ci_high)}
        </span>
      </span>
    </li>
  );
}

function Citation({ e, labels }: { e: CaseExample; labels: Record<string, string> }) {
  const href = `/cases/${e.case_id}?o=${e.offset}&l=${e.quote.length}#quote`;
  return (
    <figure className="border-l-2 border-border-strong pl-4">
      <blockquote className="font-serif text-[16px] leading-[1.6] text-foreground">«{e.quote}»</blockquote>
      <figcaption className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] leading-5 text-muted-foreground">
        <span className="text-secondary">
          {[e.court, e.case_number && `дело № ${e.case_number}`, e.decision_date && ruDate(e.decision_date)].filter(Boolean).join(", ") || "Решение из базы"}
        </span>
        {e.outcome && <span>исход: {labels[e.outcome] ?? e.outcome}</span>}
        <span className="tabular-nums">символы {nf(e.offset)}–{nf(e.offset + e.quote.length)}</span>
        <Link className={linkClass} href={href}>
          в тексте решения
        </Link>
        {webUrl(e.url) && (
          <a className={linkClass} href={webUrl(e.url)!} target="_blank" rel="noreferrer noopener">
            первоисточник
          </a>
        )}
      </figcaption>
    </figure>
  );
}

function ScenarioBlock({ s, index, labels }: { s: Scenario; index: number; labels: Record<string, string> }) {
  return (
    <section className="border-t border-border py-6 first:border-t-0 first:pt-0" aria-labelledby={`sc-${index}`}>
      <div className="flex gap-4">
        <span className="w-6 shrink-0 pt-0.5 font-serif text-[20px] leading-7 text-muted-foreground tabular-nums">{index + 1}</span>
        <div className="min-w-0 flex-1 space-y-5">
          <header className="space-y-1">
            <h3 id={`sc-${index}`} className="font-serif text-[20px] leading-7 text-foreground">{s.title}</h3>
            <p className="flex flex-wrap gap-x-3 text-[13px] leading-5 text-muted-foreground">
              <span className="tabular-nums text-secondary">{cases(s.n)}</span>
              {s.rare && <span className="text-warning-foreground">редкая позиция: одно дело, показано отдельно</span>}
              {s.low_data && !s.rare && <span className="text-warning-foreground">мало данных, доли неустойчивы</span>}
            </p>
            {s.description && <p className="max-w-[64ch] pt-1 text-[14px] leading-[1.55] text-secondary">{s.description}</p>}
          </header>

          {s.outcomes.length > 0 ? (
            <ul className="space-y-3">
              {s.outcomes.map((o) => (
                <OutcomeRow key={o.label} o={o} label={labels[o.label] ?? o.label} total={s.n} />
              ))}
            </ul>
          ) : (
            <p className="text-[14px] text-secondary">Исходы по этому сценарию по базе установить нельзя.</p>
          )}

          {s.factors.length > 0 && (
            <div>
              <h4 className="mb-2 text-[14px] font-medium text-foreground">На что ссылались суды</h4>
              <table className="w-full max-w-[44rem] text-left text-[14px] leading-5">
                <thead className="sr-only">
                  <tr><th>Фактор</th><th>Дел</th><th>Исходы при факторе</th></tr>
                </thead>
                <tbody>
                  {s.factors.map((f) => (
                    <tr key={f.factor} className="border-t border-border align-baseline">
                      <td className="py-2 pr-4 text-foreground">{f.label}</td>
                      <td className="whitespace-nowrap py-2 pr-4 tabular-nums text-secondary">
                        {f.n} из {s.n} · {pct(f.share)}
                      </td>
                      <td className="hidden py-2 text-[13px] text-muted-foreground md:table-cell">
                        {f.outcomes.map((o) => `${labels[o.label] ?? o.label} ${pct(o.share)}`).join(", ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

        </div>
      </div>
    </section>
  );
}

function SourceLink({ s, cases: known }: { s: SourceRef; cases: Map<string, CaseExample> }) {
  if (s.kind === "case") {
    const q = s.quote !== undefined && s.offset !== undefined ? `?o=${s.offset}&l=${s.quote.length}#quote` : "";
    const e = known.get(s.case_id);
    const name = e ? [e.court, e.case_number && `№ ${e.case_number}`].filter(Boolean).join(", ") : "решение в базе";
    return (
      <Link className={linkClass} href={`/cases/${s.case_id}${q}`}>
        {name}
      </Link>
    );
  }
  if (s.kind === "stat") return <span>расчёт по базе</span>;
  return <span>{describeSource(s)}</span>;
}

/** Three visible limitations; detailed notes stay available on demand. */
function limitationItems(report: Report): string[] {
  const l = report.limitations;
  return [
    `Проверено решений-кандидатов: ${nf(l.checked)}; в статистику вошло ${cases(l.relevant)}.`,
    `Период: ${periodText(l.period.from, l.period.to) ?? "без ограничений"}. Регионы: ${l.regions.join(", ") || "все"}. Инстанции: ${
      l.instances.map((i) => INSTANCE_NAMES[i] ?? i).join(", ") || "все"
    }. Источники вне базы: ${l.missing_sources.join(", ") || "не указаны"}.`,
    l.low_data.length ? `Мало данных (n < 5) по ${l.low_data.length} сценариям; они отмечены выше.` : "Сценариев с n < 5 нет.",
  ];
}

/** Table of contents for the standalone report page. */
export function ReportOutline({ report }: { report: Report }) {
  const link = "block rounded-md px-2 py-1 text-[13px] leading-5 text-secondary transition-colors hover:bg-raised hover:text-foreground";
  const { detailed, compact } = selectScenarioEntries(report);
  return (
    <nav aria-label="Содержание справки" className="space-y-1">
      <p className="px-2 pb-1 text-[13px] font-medium text-foreground">Содержание</p>
      <a className={link} href="#scenarios">Сценарии и доли исходов</a>
      {detailed.map(({ scenario: s, index: original }, position) => (
        <a key={original} className={`${link} pl-5`} href={`#sc-${position}`}>
          <span className="tabular-nums text-muted-foreground">{position + 1}.</span> {s.title}
        </a>
      ))}
      {compact.length > 0 && <a className={`${link} pl-5`} href="#other-scenarios">Другие сценарии</a>}
      {selectReportExamples(report).length > 0 && <a className={link} href="#examples">Примеры из решений</a>}
      <a className={link} href="#uncovered">Не охвачено практикой</a>
      {report.opinion && <a className={link} href="#opinion">Правовое заключение (мнение модели)</a>}
      <a className={link} href="#limitations">Ограничения</a>
      {report.claims.length > 0 && <a className={link} href="#sources">Источники</a>}
    </nav>
  );
}

/** Renders a stored Report. «Не охвачено» and «Ограничения» come from the structured Report and are always shown. */
export function ReportView({ data }: { data: ReportViewData }) {
  const { report, status } = data;
  const labels = data.outcome_labels ?? {};
  const linked = linkClaims(data.text ? splitNarrative(data.text) : "", report.claims);
  const narrative = linked.text;
  const cited = linked.citations;
  const known = new Map(report.scenarios.flatMap((s) => s.examples.map((e) => [e.case_id, e] as const)));
  const { detailed, compact } = selectScenarioEntries(report);
  const examples = selectReportExamples(report);
  return (
    <article className="space-y-12">
      {status === "flagged" && (
        <p role="alert" className="rounded-lg bg-warning px-4 py-3 text-[14px] leading-5 text-warning-foreground">
          Справка не прошла автоматическую проверку полностью. Сверьте утверждения и цитаты с текстами решений.
        </p>
      )}
      {data.verification && <AuditDetails verification={data.verification} />}
      {narrative && (
        <div className="prose-doc max-w-[68ch]">
          <RichText text={narrative} claimCount={report.claims.length} />
        </div>
      )}

      <section aria-labelledby="scenarios">
        <SectionTitle
          id="scenarios"
          note="Доли посчитаны по делам из базы, одно дело — один голос. Полоса — доля исхода, линия под ней — 95% доверительный интервал (Вилсон)."
        >
          Сценарии и доли исходов
        </SectionTitle>
        {report.scenarios.length === 0 ? (
          <p className="text-[14px] text-secondary">Релевантных дел в базе не найдено: по базе установить нельзя.</p>
        ) : (
          <div className="rounded-xl border border-border bg-surface px-5 py-6 sm:px-6 print-plain">
            {detailed.map(({ scenario: s, index: original }, position) => (
              <ScenarioBlock key={`${original}-${s.title}`} s={s} index={position} labels={labels} />
            ))}
            {compact.length > 0 && (
              <section id="other-scenarios" className="scroll-mt-20 border-t border-border pt-6" aria-labelledby="other-scenarios-title">
                <h3 id="other-scenarios-title" className="mb-3 font-serif text-[20px] leading-7 text-foreground">Другие сценарии</h3>
                <ul className="space-y-2 text-[14px] leading-[1.55] text-secondary">
                  {compact.map(({ scenario: s, index: i }) => (
                    <li key={`${i}-${s.title}`}>
                      <span className="text-foreground">{s.title}</span>: n={s.n}{s.rare ? ", редкая позиция" : ""}; {s.outcomes.map((o) => `${labels[o.label] ?? o.label} ${pct(o.share)}`).join(", ") || "исходы по базе установить нельзя"}.
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </section>

      {examples.length > 0 && (
        <section aria-labelledby="examples">
          <SectionTitle id="examples">Примеры из решений</SectionTitle>
          <div className="space-y-6">
            {examples.map((example) => <Citation key={`${example.case_id}-${example.offset}`} e={example} labels={labels} />)}
          </div>
        </section>
      )}

      <section aria-labelledby="uncovered">
        <SectionTitle id="uncovered" note="Сценарии, которые следуют из норм и разъяснений, но дел по ним в базе нет.">
          Не охвачено практикой в базе
        </SectionTitle>
        {report.uncovered_scenarios.length === 0 ? (
          <p className="text-[14px] text-secondary">Сценариев без дел не выявлено.</p>
        ) : (
          <ul className="divide-y divide-border border-y border-border">
            {report.uncovered_scenarios.map((u) => (
              <li key={u.title} className="py-3">
                <p className="font-serif text-[16px] leading-6 text-foreground">{u.title}</p>
                {u.basis && <p className="mt-0.5 text-[14px] leading-5 text-secondary">{u.basis}</p>}
                <p className="mt-1 text-[13px] text-muted-foreground">Дел по сценарию в базе нет: по базе установить нельзя.</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {report.opinion && (
        <section aria-labelledby="opinion" className="rounded-xl border border-warning bg-warning/35 px-5 py-6 sm:px-6">
          <SectionTitle id="opinion" note={report.opinion.disclaimer}>
            Правовое заключение (мнение модели)
          </SectionTitle>
          <div className="prose-doc max-w-[68ch] text-secondary">
            <RichText text={report.opinion.text} claimCount={0} />
          </div>
          <footer className="mt-5 space-y-1 border-t border-warning pt-4 text-[13px] leading-5 text-muted-foreground">
            <p>Модель: {report.opinion.model}</p>
            {report.opinion.provisions.length > 0 && (
              <p>Нормы: {report.opinion.provisions.map(describeSource).join("; ")}</p>
            )}
          </footer>
        </section>
      )}

      <section aria-labelledby="limitations">
        <SectionTitle id="limitations">Ограничения</SectionTitle>
        <ul className="max-w-[68ch] space-y-2 text-[14px] leading-[1.55] text-secondary">
          {limitationItems(report).map((line) => (
            <li key={line} className="relative pl-4 before:absolute before:left-0 before:top-[0.6em] before:h-px before:w-2 before:bg-muted-foreground">
              {line}
            </li>
          ))}
        </ul>
        {report.limitations.notes.length > 0 && (
          <details className="mt-3 max-w-[68ch] text-[13px] leading-5 text-muted-foreground">
            <summary className="cursor-pointer text-secondary">Все оговорки ({report.limitations.notes.length})</summary>
            <ul className="mt-2 space-y-1">{report.limitations.notes.map((note) => <li key={note}>{note}</li>)}</ul>
          </details>
        )}
      </section>

      {cited.length > 0 && (
        <section aria-labelledby="sources">
          <SectionTitle id="sources">Источники</SectionTitle>
          <ol className="max-w-[72ch] space-y-3 text-[14px] leading-5">
            {cited.map(({ number, claimIndex }) => {
              const c = report.claims[claimIndex]!;
              return (
                <li key={number} id={`fn-${number}`} className="grid scroll-mt-20 grid-cols-[2rem_1fr] gap-2">
                  <span className="tabular-nums text-muted-foreground">[{number}]</span>
                  <span>
                    <span className="text-foreground">{c.text}</span>
                    <span className="mt-0.5 block text-[13px] text-muted-foreground">
                      {c.sources.map((s, i) => (
                        <span key={i}>
                          {i > 0 && "; "}
                          <SourceLink s={s} cases={known} />
                        </span>
                      ))}
                    </span>
                  </span>
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </article>
  );
}
