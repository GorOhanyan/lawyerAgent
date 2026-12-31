"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { QueryStatus } from "@/app/_lib/reports";
import { ReportProgress } from "./chat";
import { ErrorNote } from "@/components/ui/error-note";

export function ReportPending({ queryId, initialStage }: { queryId: string; initialStage: QueryStatus["stage"] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState(initialStage);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const res = await fetch(`/api/queries/${queryId}/status`, { cache: "no-store" });
        const body = await res.json().catch(() => ({}));
        if (!active) return;
        if (!res.ok) throw new Error(body.message ?? "Не удалось получить статус справки. Обновите страницу.");
        const status = body as QueryStatus;
        setStage(status.stage);
        if (status.status === "completed") {
          router.refresh();
          return;
        }
        if (status.status === "failed") {
          setError(status.message ?? "Не удалось построить справку. Повторите запрос.");
          return;
        }
        timer = setTimeout(poll, 1500);
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : "Не удалось получить статус справки.");
      }
    };
    timer = setTimeout(poll, 1500);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [queryId, router]);

  if (error) return <ErrorNote>{error}</ErrorNote>;
  return <ReportProgress stage={stage} />;
}
