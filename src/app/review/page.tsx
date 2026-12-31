import type { Metadata } from "next";
import { listReviewItems } from "@/app/_lib/review";
import { currentReviewAccess } from "@/app/_lib/session";
import { ReviewList } from "@/components/review-list";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Проверка разметки" };

export default async function ReviewPage() {
  const [items, access] = await Promise.all([listReviewItems(), currentReviewAccess()]);
  return (
    <main className="mx-auto max-w-[1240px] px-4 pb-24 pt-10 sm:px-8 sm:pt-14">
      <header className="mb-8 max-w-[44rem] space-y-3">
        <h1 className="font-serif text-[32px] leading-[1.15] text-foreground sm:text-[40px]">Проверка разметки</h1>
        <p className="text-[16px] leading-[1.6] text-secondary">
          Решения, по которым модели разошлись в исходе или не уверены в нём. Пока юрист не выберет исход, дело не попадает в статистику справок.
        </p>
      </header>
      <ReviewList items={items} readOnly={access !== "ok"} />
    </main>
  );
}
