"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ReviewError, resolveReviewItem } from "@/app/_lib/review";
import { currentReviewAccess } from "@/app/_lib/session";

export type ReviewActionState = { ok: boolean; message: string } | null;

const MAX_REVIEWER_CHARS = 200;

/**
 * Form action of /review: `outcome` = code to confirm, or intent=reject. A server action can be called by a direct POST
 * to any page, so it checks access itself, whatever the page and the middleware did.
 */
export async function resolveReviewAction(_prev: ReviewActionState, form: FormData): Promise<ReviewActionState> {
  const access = await currentReviewAccess();
  if (access === "login") return { ok: false, message: "Нужен вход по паролю" };
  if (access === "closed") return { ok: false, message: "Изменение разметки выключено" };

  const itemId = String(form.get("itemId") ?? "");
  const intent = String(form.get("intent") ?? "confirm");
  const outcome = String(form.get("outcome") ?? "");
  const reviewer = String(form.get("reviewer") ?? "").trim().slice(0, MAX_REVIEWER_CHARS) || undefined;
  if (!z.string().uuid().safeParse(itemId).success) return { ok: false, message: "Не указан элемент очереди" };
  if (intent !== "confirm" && intent !== "reject") return { ok: false, message: "Неизвестное действие" };
  if (intent === "confirm" && !outcome) return { ok: false, message: "Выберите исход" };
  try {
    await resolveReviewItem({ itemId, reviewer, decision: intent === "reject" ? { action: "reject" } : { action: "confirm", outcome } });
  } catch (e) {
    if (e instanceof ReviewError) return { ok: false, message: e.message };
    console.error("review action failed", e);
    return { ok: false, message: "Не удалось сохранить решение" };
  }
  revalidatePath("/review");
  return { ok: true, message: intent === "reject" ? "Карточка отклонена" : "Исход подтверждён" };
}
