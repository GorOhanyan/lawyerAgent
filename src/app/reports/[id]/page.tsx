import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { loadReport } from "@/app/_lib/reports";
import type { ReportStage } from "@/core/synthesis";
import { PrintButton } from "@/components/print-button";
import { ReportPending } from "@/components/report-pending";
import { ReportOutline, ReportView } from "@/components/report-view";
import { buttonVariants } from "@/components/ui/button";
import { getRegistry } from "@/plugins/registry";
import { ErrorNote } from "@/components/ui/error-note";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Справка" };

function scopeNames(jurisdiction: string, domain: string): [string, string] {
  const registry = getRegistry();
  let j = jurisdiction;
  let d = domain;
  try {
    j = registry.jurisdiction(jurisdiction).manifest.name;
  } catch {
    /* unknown plugin: keep the code */
  }
  try {
    d = registry.domain(domain).name;
  } catch {
    /* unknown plugin: keep the code */
  }
  return [j, d];
}

export default async function ReportPage({ params }: { params: Promise<{ id: string }> }) {
  const stored = await loadReport((await params).id);
  if (!stored) notFound();
  if (stored.status === "draft" || stored.status === "failed") {
    const progress = stored.verification?.progress as { stage?: ReportStage; message?: string } | undefined;
    return (
      <main className="mx-auto max-w-[760px] px-4 pb-24 pt-10 sm:px-8">
        <Link href="/detailed" className="text-[14px] text-muted-foreground hover:text-foreground">Новый вопрос</Link>
        <header className="my-8 space-y-3 border-b border-border pb-6">
          <p className="text-[13px] text-muted-foreground">Аналитическая справка по судебной практике</p>
          <h1 className="font-serif text-[28px] leading-[1.25] text-foreground">{stored.report.query}</h1>
        </header>
        {stored.status === "failed" ? (
          <ErrorNote>{progress?.message ?? "Не удалось построить справку. Повторите запрос."}</ErrorNote>
        ) : (
          <ReportPending queryId={stored.query_id} initialStage={progress?.stage ?? "queued"} />
        )}
      </main>
    );
  }
  const [jName, dName] = scopeNames(stored.report.jurisdiction, stored.report.domain);
  const created = new Date(stored.created_at).toLocaleString("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  return (
    <main className="mx-auto max-w-[1240px] px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
      <div className="no-print mb-8 flex flex-wrap items-center gap-2">
        <Link href="/detailed" className="mr-auto text-[14px] text-muted-foreground hover:text-foreground">Новый вопрос</Link>
        <a className={buttonVariants({ variant: "ghost", size: "sm" })} href={`/api/reports/${stored.report_id}/export`}>Скачать .md</a>
        <PrintButton />
      </div>
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_232px] lg:gap-14">
        <div className="min-w-0">
          <header className="mb-10 max-w-[52rem] space-y-3 border-b border-border pb-8">
            <p className="text-[13px] text-muted-foreground">Аналитическая справка по судебной практике</p>
            <h1 className="font-serif text-[28px] leading-[1.25] text-foreground sm:text-[34px]">{stored.report.query}</h1>
            <p className="flex flex-wrap gap-x-3 text-[14px] text-secondary">
              <span>{jName}</span>
              <span aria-hidden className="text-muted-foreground">·</span>
              <span>{dName}</span>
              <span aria-hidden className="text-muted-foreground">·</span>
              <span className="tabular-nums">{created}</span>
            </p>
          </header>
          <ReportView data={stored} />
        </div>
        <aside className="no-print hidden lg:block">
          <div className="sticky top-20">
            <ReportOutline report={stored.report} />
          </div>
        </aside>
      </div>
    </main>
  );
}
