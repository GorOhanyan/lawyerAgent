"use client";
import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { parseRuDate, periodText } from "@/app/_lib/format";
import type { QueryStatus } from "@/app/_lib/reports";
import { FilterPopover } from "@/components/filter-popover";
import { ReportView, type ReportViewData } from "@/components/report-view";
import { Button } from "@/components/ui/button";
import { cn, linkClass } from "@/lib/utils";
import { ErrorNote } from "@/components/ui/error-note";

export interface ChatOptions {
  jurisdictions: { code: string; name: string }[];
  domains: { slug: string; name: string; jurisdictions: string[] }[];
  /** Regions present in the base, for the region filter. */
  regions?: string[];
  /** Years covered by the base, newest first, for period presets. */
  years?: number[];
  /** false = no LLM key: the report cannot be built, the form explains why. */
  llmReady?: boolean;
  examples?: { domain: string; text: string }[];
}

const INSTANCES = [
  ["first", "Первая инстанция"],
  ["appeal", "Апелляция"],
  ["cassation", "Кассация"],
  ["supervisory", "Надзор"],
  ["supreme", "Верховный суд"],
] as const;

type Turn =
  | { id: number; question: string; state: "pending"; stage: QueryStatus["stage"]; reportId?: string }
  | { id: number; question: string; state: "error"; message: string }
  | { id: number; question: string; state: "done"; data: ReportViewData & { report_id: string } };

const PROGRESS_STEPS: { stage: QueryStatus["stage"]; label: string }[] = [
  { stage: "search", label: "Поиск решений" },
  { stage: "filter", label: "Фильтр релевантности" },
  { stage: "stats", label: "Расчёт статистики" },
  { stage: "synthesis", label: "Текст справки" },
  { stage: "verify", label: "Проверка цитат и источников" },
];

export function ReportProgress({ stage }: { stage: QueryStatus["stage"] }) {
  const current = stage === "queued" ? -1 : stage === "done" ? PROGRESS_STEPS.length : PROGRESS_STEPS.findIndex((step) => step.stage === stage);
  return (
    <div className="rounded-xl border border-border bg-surface px-5 py-4">
      <p className="mb-3 text-[14px] text-secondary">Справка строится в фоне. Обычно это занимает несколько минут.</p>
      <ol className="space-y-2">
        {PROGRESS_STEPS.map((step, index) => {
          const state = index < current ? "готово" : index === current || (current === -1 && index === 0) ? "сейчас" : "ожидает";
          return (
            <li key={step.stage} className="flex items-center gap-3 text-[14px]" aria-current={state === "сейчас" ? "step" : undefined}>
              <span className={state === "готово" ? "text-primary" : state === "сейчас" ? "text-foreground" : "text-muted-foreground"} aria-hidden>{state === "готово" ? "✓" : "○"}</span>
              <span className={state === "ожидает" ? "text-muted-foreground" : "text-foreground"}>{step.label}</span>
              <span className="ml-auto text-[12px] text-muted-foreground">{state}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const input = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-[14px] placeholder:text-muted-foreground/80";
const optionRow = "flex min-h-8 cursor-pointer items-center gap-2.5 rounded-md px-2 text-[14px] hover:bg-raised";

function PeriodPanel({ years, from, to, onApply, close }: { years: number[]; from: string; to: string; onApply: (f: string, t: string) => void; close: () => void }) {
  const [f, setF] = useState(from ? from.split("-").reverse().join(".") : "");
  const [t, setT] = useState(to ? to.split("-").reverse().join(".") : "");
  const fIso = f.trim() ? parseRuDate(f) : "";
  const tIso = t.trim() ? parseRuDate(t) : "";
  const invalid = fIso === null || tIso === null || (fIso && tIso && fIso > tIso);
  const preset = (a: string, b: string) => {
    onApply(a, b);
    close();
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="h-7 rounded-md border border-border px-2 text-[13px] hover:bg-raised" onClick={() => preset("", "")}>Весь период</button>
        {years.map((y) => (
          <button key={y} type="button" className="h-7 rounded-md border border-border px-2 text-[13px] tabular-nums hover:bg-raised" onClick={() => preset(`${y}-01-01`, `${y}-12-31`)}>
            {y}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1 text-[13px] text-secondary">
          <span>С</span>
          <input className={cn(input, "tabular-nums")} inputMode="numeric" placeholder="дд.мм.гггг" value={f} onChange={(e) => setF(e.target.value)} />
        </label>
        <label className="space-y-1 text-[13px] text-secondary">
          <span>По</span>
          <input className={cn(input, "tabular-nums")} inputMode="numeric" placeholder="дд.мм.гггг" value={t} onChange={(e) => setT(e.target.value)} />
        </label>
      </div>
      {invalid && <p className="text-[13px] text-danger">Даты в формате дд.мм.гггг, начало не позже конца</p>}
      <Button type="button" size="sm" className="w-full" disabled={Boolean(invalid)} onClick={() => preset(fIso || "", tIso || "")}>
        Применить
      </Button>
    </div>
  );
}

function RegionsPanel({ all, selected, onChange }: { all: string[]; selected: string[]; onChange: (v: string[]) => void }) {
  const [q, setQ] = useState("");
  const shown = all.filter((r) => r.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="space-y-2">
      <input className={input} placeholder="Найти регион" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Найти регион" />
      <div className="max-h-64 overflow-y-auto">
        {shown.length === 0 && <p className="px-2 py-2 text-[13px] text-muted-foreground">Такого региона в базе нет</p>}
        {shown.map((r) => (
          <label key={r} className={optionRow}>
            <input type="checkbox" className="accent-primary" checked={selected.includes(r)} onChange={(e) => onChange(e.target.checked ? [...selected, r] : selected.filter((x) => x !== r))} />
            {r}
          </label>
        ))}
      </div>
      {selected.length > 0 && (
        <button type="button" className="px-2 text-[13px] text-primary hover:underline" onClick={() => onChange([])}>Сбросить</button>
      )}
    </div>
  );
}

export function Chat({ options }: { options: ChatOptions }) {
  const llmReady = options.llmReady ?? true;
  const [jurisdiction, setJurisdiction] = useState(options.jurisdictions[0]?.code ?? "");
  const domainsHere = options.domains.filter((d) => d.jurisdictions.length === 0 || d.jurisdictions.includes(jurisdiction));
  const [domain, setDomain] = useState(domainsHere[0]?.slug ?? "");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [instances, setInstances] = useState<string[]>([]);
  const [regions, setRegions] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const busy = turns.some((t) => t.state === "pending");
  const seq = useRef(0);
  const box = useRef<HTMLTextAreaElement>(null);
  const currentDomain = domainsHere.some((d) => d.slug === domain) ? domain : (domainsHere[0]?.slug ?? "");

  const update = (id: number, next: Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? next : t)));

  async function submit(e: FormEvent) {
    e.preventDefault();
    const question = text.trim();
    if (question.length < 3 || busy || !currentDomain || !llmReady) return;
    const id = ++seq.current;
    setTurns((ts) => [{ id, question, state: "pending", stage: "queued" }, ...ts]);
    setText("");
    try {
      const res = await fetch("/api/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: question,
          jurisdiction,
          domain: currentDomain,
          ...(from ? { period_from: from } : {}),
          ...(to ? { period_to: to } : {}),
          ...(instances.length ? { instances } : {}),
          ...(regions.length ? { regions } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message ?? (body.issues?.[0]?.message as string | undefined) ?? "Не удалось поставить справку в очередь");
      let status = body as QueryStatus;
      if (!status.query_id) throw new Error("Сервер не вернул идентификатор запроса");

      while (status.status !== "completed") {
        if (status.status === "failed") throw new Error(status.message ?? "Не удалось построить справку. Повторите запрос.");
        update(id, { id, question, state: "pending", stage: status.stage, ...(status.report_id ? { reportId: status.report_id } : {}) });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const poll = await fetch(`/api/queries/${status.query_id}/status`, { cache: "no-store" });
        const next = await poll.json().catch(() => ({}));
        if (!poll.ok) throw new Error(next.message ?? "Не удалось получить статус справки. Обновите страницу.");
        status = next as QueryStatus;
      }
      if (!status.report_id) throw new Error("Справка готова, но ссылка на неё не получена");
      update(id, { id, question, state: "pending", stage: "done", reportId: status.report_id });
      const reportRes = await fetch(`/api/reports/${status.report_id}`, { cache: "no-store" });
      const report = await reportRes.json().catch(() => ({}));
      if (!reportRes.ok) throw new Error("Справка готова, но не удалось её загрузить. Откройте её по ссылке позже.");
      update(id, { id, question, state: "done", data: report });
    } catch (err) {
      update(id, { id, question, state: "error", message: err instanceof Error ? err.message : "Не удалось построить справку" });
    }
  }

  const domainName = domainsHere.find((d) => d.slug === currentDomain)?.name ?? "не выбрано";
  const instanceText =
    instances.length === 0 ? "все" : instances.length === 1 ? INSTANCES.find(([c]) => c === instances[0])![1] : `выбрано ${instances.length}`;
  const regionText = regions.length === 0 ? "все" : regions.length === 1 ? regions[0]! : `выбрано ${regions.length}`;
  const examples = options.examples ?? [];

  return (
    <div className="space-y-10">
      <form onSubmit={submit} className="rounded-xl border border-border-strong bg-surface shadow-[0_1px_2px_rgb(29_28_25/0.05)]">
        <label htmlFor="question" className="sr-only">Вопрос</label>
        <textarea
          id="question"
          ref={box}
          rows={4}
          maxLength={4000}
          className="block min-h-32 w-full resize-y rounded-t-xl bg-transparent px-5 pb-3 pt-4 text-[16px] leading-[1.55] placeholder:text-muted-foreground/80 focus-visible:outline-none"
          placeholder="Опишите ситуацию или вопрос. Например: можно ли уточнить границы участка, если площадь увеличивается более чем на 10%?"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(e);
          }}
        />
        <div className="flex flex-col gap-3 border-t border-border px-3 py-3 sm:flex-row sm:items-center sm:px-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <FilterPopover label="Направление" value={domainName} active hideLabel>
              {(close) => (
                <div className="space-y-2">
                  {options.jurisdictions.length > 1 && (
                    <select className={input} value={jurisdiction} aria-label="Юрисдикция" onChange={(e) => { setJurisdiction(e.target.value); setDomain(""); }}>
                      {options.jurisdictions.map((j) => <option key={j.code} value={j.code}>{j.name}</option>)}
                    </select>
                  )}
                  <div role="radiogroup" aria-label="Направление">
                    {domainsHere.map((d) => (
                      <label key={d.slug} className={optionRow}>
                        <input type="radio" name="domain" className="accent-primary" checked={d.slug === currentDomain} onChange={() => { setDomain(d.slug); close(); }} />
                        {d.name}
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </FilterPopover>
            <FilterPopover label="Период" value={periodText(from, to) ?? "весь"} active={Boolean(from || to)}>
              {(close) => <PeriodPanel years={options.years ?? []} from={from} to={to} close={close} onApply={(f, t) => { setFrom(f); setTo(t); }} />}
            </FilterPopover>
            <FilterPopover label="Инстанции" value={instanceText} active={instances.length > 0}>
              {() => (
                <fieldset>
                  <legend className="sr-only">Инстанции</legend>
                  {INSTANCES.map(([code, name]) => (
                    <label key={code} className={optionRow}>
                      <input type="checkbox" className="accent-primary" checked={instances.includes(code)} onChange={(e) => setInstances((v) => (e.target.checked ? [...v, code] : v.filter((x) => x !== code)))} />
                      {name}
                    </label>
                  ))}
                  <p className="px-2 pt-1 text-[13px] text-muted-foreground">Ничего не выбрано — все инстанции</p>
                </fieldset>
              )}
            </FilterPopover>
            <FilterPopover label="Регионы" value={regionText} active={regions.length > 0}>
              {() => <RegionsPanel all={options.regions ?? []} selected={regions} onChange={setRegions} />}
            </FilterPopover>
          </div>
          <div className="flex items-center gap-3 sm:ml-auto">
            <Button type="submit" title="Ctrl + Enter" className="w-full sm:w-auto" disabled={!llmReady || busy || text.trim().length < 3 || !currentDomain}>
              {busy ? "Готовлю справку…" : "Получить справку"}
            </Button>
          </div>
        </div>
      </form>

      {turns.length === 0 && examples.length > 0 && (
        <section aria-labelledby="examples">
          <h2 id="examples" className="mb-3 text-[14px] font-medium text-foreground">Примеры вопросов</h2>
          <ul className="divide-y divide-border border-y border-border">
            {examples.map((ex) => (
              <li key={ex.text}>
                <button
                  type="button"
                  className="group flex w-full flex-col gap-0.5 px-1 py-3 text-left transition-colors hover:bg-raised/60 sm:flex-row sm:items-baseline sm:gap-6"
                  onClick={() => {
                    setText(ex.text);
                    setDomain(ex.domain);
                    box.current?.focus();
                  }}
                >
                  <span className="w-48 shrink-0 text-[13px] text-muted-foreground">{options.domains.find((d) => d.slug === ex.domain)?.name}</span>
                  <span className="font-serif text-[16px] leading-6 text-foreground group-hover:text-primary">{ex.text}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="space-y-16" aria-live="polite">
        {turns.map((t) => (
          <section key={t.id} className="space-y-6">
            <header className="space-y-2 border-b border-border pb-4">
              <p className="text-[13px] text-muted-foreground">Вопрос</p>
              <h2 className="font-serif text-[24px] leading-[1.3] text-foreground">{t.question}</h2>
              {t.state === "done" && (
                <p className="no-print flex flex-wrap gap-4 pt-1 text-[14px]">
                  <Link className={linkClass} href={`/reports/${t.data.report_id}`}>Открыть справку отдельно и распечатать</Link>
                  <a className={linkClass} href={`/api/reports/${t.data.report_id}/export`}>Скачать .md</a>
                </p>
              )}
            </header>
            {t.state === "pending" && (
              <div className="space-y-4">
                <ReportProgress stage={t.stage} />
                {t.stage === "done" && t.reportId && <Link className={linkClass} href={`/reports/${t.reportId}`}>Справка готова — открыть отчёт</Link>}
              </div>
            )}
            {t.state === "error" && (
              <ErrorNote>{t.message}</ErrorNote>
            )}
            {t.state === "done" && <ReportView data={t.data} />}
          </section>
        ))}
      </div>
    </div>
  );
}
