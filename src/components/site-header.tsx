"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { logoutAction } from "@/app/login/actions";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/", label: "Чат", short: "Чат", match: (p: string) => p === "/" },
  { href: "/detailed", label: "Подробная справка", short: "Справка", match: (p: string) => p.startsWith("/detailed") || p.startsWith("/reports") },
  { href: "/cases", label: "База решений", short: "База", match: (p: string) => p.startsWith("/cases") },
  { href: "/review", label: "Проверка разметки", short: "Проверка", match: (p: string) => p.startsWith("/review") },
];

export function SiteHeader({ signedIn }: { signedIn: boolean }) {
  const path = usePathname() ?? "/";
  return (
    <header className="no-print sticky top-0 z-30 border-b border-border bg-background/95 backdrop-blur-[2px]">
      <nav className="mx-auto flex h-14 max-w-[1240px] items-center gap-6 px-4 sm:gap-8 sm:px-8" aria-label="Разделы">
        <Link href="/" className="flex shrink-0 items-baseline gap-2">
          <span className="font-serif text-[19px] font-bold leading-none text-foreground">lawyerAI</span>
          <span className="hidden text-[13px] text-muted-foreground lg:inline">судебная практика в цифрах и цитатах</span>
        </Link>
        <ul className="-mx-2 flex min-w-0 items-center gap-1 overflow-x-auto sm:ml-auto">
          {NAV.map((n) => {
            const active = n.match(path);
            return (
              <li key={n.href}>
                <Link
                  href={n.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "block whitespace-nowrap rounded-md px-2 py-1.5 text-[14px] transition-colors duration-150 sm:px-3",
                    active ? "bg-raised text-foreground" : "text-secondary hover:bg-raised/60 hover:text-foreground",
                  )}
                >
                  <span className="sm:hidden">{n.short}</span>
                  <span className="hidden sm:inline">{n.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
        {signedIn && (
          <form action={logoutAction} className="shrink-0">
            <button type="submit" className="text-[14px] text-muted-foreground hover:text-foreground">Выйти</button>
          </form>
        )}
      </nav>
    </header>
  );
}
