import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { passwordRequired } from "@/app/_lib/access";
import { hasSession } from "@/app/_lib/session";
import { LoginForm } from "@/components/login-form";
import { internalPath } from "@/lib/links";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Вход" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const raw = (await searchParams).next;
  const next = internalPath(typeof raw === "string" ? raw : "") ?? "/";
  if (!passwordRequired() || (await hasSession())) redirect(next);
  return (
    <main className="mx-auto max-w-[420px] px-4 pb-24 pt-14 sm:pt-20">
      <h1 className="mb-6 font-serif text-[30px] leading-[1.15] text-foreground">Вход</h1>
      <LoginForm next={next} />
    </main>
  );
}
