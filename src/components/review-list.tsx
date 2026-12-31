"use client";
import Link from "next/link";
import { useActionState } from "react";
import { resolveReviewAction, type ReviewActionState } from "@/app/review/actions";
import { nf, plural, ruDate } from "@/app/_lib/format";
import type { ReviewItem } from "@/app/_lib/review";
import { Button } from "@/components/ui/button";
import { linkClass } from "@/lib/utils";

const REASONS: Record<string, string> = {
  outcome_disagreement: "Модели разошлись в исходе",
  outcome_low_confidence: "Модели не уверены в исходе",
};


function ReviewCard({ item, readOnly }: { item: ReviewItem; readOnly: boolean }) {
  const [state, action, pending] = useActionState<ReviewActionState, FormData>(resolveReviewAction, null);
  const label = (code: string | null) => item.outcomes.find((o) => o.code === code)?.label ?? "не определён";
  const locked = readOnly || state?.ok === true;
  return (
    <article className="rounded-xl border border-border bg-surface">
      <div className="grid gap-0 lg:grid-cols-[minmax(0,1fr)_352px]">
        <div className="min-w-0 space-y-4 p-5 sm:p-6">
          <header className="space-y-1">
            <p className="text-[13px] text-warning-foreground">{REASONS[item.reason] ?? "Требует проверки"}</p>
            <h2 className="text-[16px] font-medium leading-6">
              <Link className="text-foreground hover:text-primary" href={`/cases/${item.decision.id}`}>
                {item.decision.court}
              </Link>
            </h2>
            <p className="text-[13px] tabular-nums text-muted-foreground">
              дело № {item.decision.case_number} · {ruDate(item.decision.decision_date)}
            </p>
          </header>
          {item.summary && <p className="max-w-[64ch] font-serif text-[16px] leading-[1.6] text-foreground">{item.summary}</p>}
          <table className="w-full max-w-[36rem] text-left text-[14px] leading-5">
            <caption className="mb-1 text-left text-[13px] text-muted-foreground">Как разметили модели</caption>
            <thead className="sr-only">
              <tr><th>Модель</th><th>Исход</th><th>Уверенность</th></tr>
            </thead>
            <tbody>
              {item.votes.map((v, i) => (
                <tr key={i} className="border-t border-border">
                  <td className="py-2 pr-4 text-[13px] text-secondary">{v.model}</td>
                  <td className="py-2 pr-4">{v.error ? <span className="text-danger">не ответила</span> : label(v.outcome)}</td>
                  <td className="py-2 text-right tabular-nums text-secondary">{v.confidence !== undefined ? `${Math.round(v.confidence * 100)}%` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <details className="group">
            <summary className="cursor-pointer text-[14px] text-primary">
              Текст решения{item.decision.truncated ? ", начало" : ""}
            </summary>
            <div className="mt-3 max-h-80 overflow-auto rounded-lg border border-border bg-background px-5 py-4">
              <p className="prose-doc whitespace-pre-wrap text-[15px]">{item.decision.excerpt}</p>
            </div>
            <Link href={`/cases/${item.decision.id}`} className={`mt-2 inline-block text-[14px] ${linkClass}`}>Открыть полностью</Link>
          </details>
        </div>

        <form action={action} className="space-y-4 border-t border-border p-5 sm:p-6 lg:border-l lg:border-t-0">
          <input type="hidden" name="itemId" value={item.id} />
          <fieldset>
            <legend className="mb-2 text-[14px] font-medium">Исход по основному требованию</legend>
            <div className="space-y-0.5">
              {item.outcomes.map((o) => (
                <label key={o.code} className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 text-[14px] hover:bg-raised">
                  <input type="radio" name="outcome" value={o.code} defaultChecked={o.code === item.provisional_outcome} className="accent-primary" disabled={locked} />
                  {o.label}
                  {o.code === item.provisional_outcome && <span className="ml-auto text-[12px] text-muted-foreground">предварительно</span>}
                </label>
              ))}
            </div>
          </fieldset>
          <label className="block space-y-1.5 text-[13px] text-secondary">
            <span>Кто проверил</span>
            <input name="reviewer" placeholder="Фамилия" disabled={locked} className="h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-[14px] text-foreground" />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" name="intent" value="confirm" disabled={pending || locked}>Подтвердить исход</Button>
            <Button type="submit" name="intent" value="reject" variant="ghost" disabled={pending || locked} title="Не решение по существу: исключить из статистики">
              Исключить
            </Button>
          </div>
          {state && (
            <p role="status" className={`text-[14px] ${state.ok ? "text-ok" : "text-danger"}`}>
              {state.message}
            </p>
          )}
        </form>
      </div>
    </article>
  );
}

export function ReviewList({ items, readOnly }: { items: ReviewItem[]; readOnly: boolean }) {
  if (items.length === 0) {
    return (
      <div className="max-w-[44rem] rounded-xl border border-border bg-surface p-6">
        <p className="text-[16px] font-medium">Спорных решений нет</p>
        <p className="mt-2 text-[14px] leading-[1.6] text-secondary">
          Когда модели разойдутся в исходе или будут не уверены, решение появится здесь. Юрист выберет исход вручную или исключит решение, если оно не по существу спора.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {readOnly && (
        <p role="status" className="max-w-[44rem] rounded-xl border border-warning-foreground/20 bg-warning px-5 py-4 text-[14px] leading-[1.55] text-warning-foreground">
          Только просмотр: сайт открыт без пароля, поэтому менять разметку нельзя. Задайте APP_PASSWORD и войдите либо, если сайт доступен только вам, включите REVIEW_WITHOUT_PASSWORD=true.
        </p>
      )}
      <p className="text-[14px] text-secondary">
        Ждут проверки: {nf(items.length)} {plural(items.length, ["решение", "решения", "решений"])}
      </p>
      {items.map((it) => <ReviewCard key={it.id} item={it} readOnly={readOnly} />)}
    </div>
  );
}
