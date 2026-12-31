"use client";
import { useActionState } from "react";
import { loginAction } from "@/app/login/actions";
import { Button } from "@/components/ui/button";
import { ErrorNote } from "@/components/ui/error-note";

export function LoginForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState(loginAction, null);
  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="next" value={next} />
      <label className="block space-y-1.5 text-[14px] text-secondary">
        <span>Пароль</span>
        <input name="password" type="password" required autoFocus autoComplete="current-password" className="h-11 w-full rounded-lg border border-border-strong bg-surface px-3 text-[16px] text-foreground" />
      </label>
      {state && <ErrorNote>{state.message}</ErrorNote>}
      <Button type="submit" className="w-full" disabled={pending}>{pending ? "Проверяю…" : "Войти"}</Button>
    </form>
  );
}
