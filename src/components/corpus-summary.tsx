import Link from "next/link";
import type { CorpusOverview } from "@/app/_lib/corpus";
import { nf, periodText, plural } from "@/app/_lib/format";
import { linkClass } from "@/lib/utils";

/** «Что в базе»: numbers straight from the decisions table, one thin bar per domain. */
export function CorpusSummary({ overview }: { overview: CorpusOverview | null }) {
  if (!overview) {
    return (
      <section aria-labelledby="corpus" className="rounded-xl border border-border bg-surface p-5">
        <h2 id="corpus" className="text-[14px] font-medium">Состав базы</h2>
        <p className="mt-2 text-[14px] text-secondary">База данных сейчас недоступна, поэтому состав базы показать нельзя.</p>
      </section>
    );
  }
  const max = Math.max(1, ...overview.domains.map((d) => d.decisions));
  const period = periodText(overview.from, overview.to);
  return (
    <section aria-labelledby="corpus" className="rounded-xl border border-border bg-surface p-5">
      <h2 id="corpus" className="text-[14px] font-medium text-foreground">Состав базы</h2>
      <p className="mt-3 flex items-baseline gap-2">
        <span className="font-serif text-[36px] leading-none text-foreground tabular-nums">{nf(overview.total)}</span>
        <span className="text-[14px] text-secondary">{plural(overview.total, ["решение", "решения", "решений"])}</span>
      </p>
      <dl className="mt-3 grid grid-cols-3 gap-2 text-[13px] leading-5">
        {[
          [overview.cases, plural(overview.cases, ["дело", "дела", "дел"])],
          [overview.courts, plural(overview.courts, ["суд", "суда", "судов"])],
          [overview.regions, plural(overview.regions, ["регион", "региона", "регионов"])],
        ].map(([n, label]) => (
          <div key={String(label)}>
            <dt className="sr-only">{label}</dt>
            <dd>
              <span className="block text-[16px] font-medium text-foreground tabular-nums">{nf(Number(n))}</span>
              <span className="text-muted-foreground">{label}</span>
            </dd>
          </div>
        ))}
      </dl>
      {period && <p className="mt-3 text-[13px] text-muted-foreground">Решения от <span className="tabular-nums text-secondary">{period}</span></p>}

      <ul className="mt-5 space-y-3 border-t border-border pt-4">
        {overview.domains.map((d) => (
          <li key={d.slug}>
            <Link href={`/cases?d=${encodeURIComponent(d.slug)}`} className="group block">
              <span className="flex items-baseline justify-between gap-3 text-[14px] leading-5">
                <span className="text-foreground group-hover:text-primary">{d.name}</span>
                <span className={d.decisions ? "shrink-0 tabular-nums text-secondary" : "shrink-0 whitespace-nowrap text-[13px] text-muted-foreground"}>
                  {d.decisions ? nf(d.decisions) : "пока нет"}
                </span>
              </span>
              <span className="mt-1.5 block h-1 rounded-full bg-raised">
                {d.decisions > 0 && <span className="block h-1 rounded-full bg-primary/70" style={{ width: `${(d.decisions / max) * 100}%` }} />}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <Link href="/cases" className={`mt-5 inline-block text-[14px] ${linkClass}`}>
        Искать в базе решений
      </Link>
    </section>
  );
}

/** Shown instead of a failing request when the LLM key is missing. */
export function LlmNotice() {
  return (
    <div role="status" className="rounded-xl border border-warning-foreground/20 bg-warning px-5 py-4 text-[14px] leading-[1.55] text-warning-foreground">
      <p className="font-medium">Справки сейчас не строятся</p>
      <p className="mt-1">
        Не подключена языковая модель: не задан ключ OpenRouter. Поиск и чтение решений работают и без неё.{" "}
        <Link href="/cases" className="underline underline-offset-2">Открыть базу решений</Link>
      </p>
    </div>
  );
}
