"use server";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, SESSION_SECONDS, TOO_MANY_FAILURES_MESSAGE, checkPassword, createSession, passwordRequired } from "@/app/_lib/access";
import { clientKey, isThrottled, recordFailure } from "@/app/_lib/limits";
import { internalPath } from "@/lib/links";

export type LoginState = { message: string } | null;

export async function loginAction(_prev: LoginState, form: FormData): Promise<LoginState> {
  const next = internalPath(String(form.get("next") ?? "")) ?? "/";
  if (passwordRequired()) {
    const h = await headers();
    const client = clientKey(h);
    if (isThrottled(client)) return { message: TOO_MANY_FAILURES_MESSAGE };
    if (!checkPassword(String(form.get("password") ?? ""))) {
      recordFailure(client);
      return { message: "Неверный пароль" };
    }
    (await cookies()).set(SESSION_COOKIE, createSession(), {
      httpOnly: true,
      sameSite: "lax",
      // plain http stays possible on a local network
      secure: h.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https",
      path: "/",
      maxAge: SESSION_SECONDS,
    });
  }
  redirect(next);
}

export async function logoutAction(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
  redirect("/login");
}
