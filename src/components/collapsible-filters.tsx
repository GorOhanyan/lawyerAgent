"use client";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Filters are always visible on wide screens and fold behind one button on phones (rendered once, so form fields are not duplicated). */
export function CollapsibleFilters({ children, summary, initiallyOpen = false }: { children: ReactNode; summary: string; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <div className="rounded-xl border border-border bg-surface lg:rounded-none lg:border-0 lg:bg-transparent">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-11 w-full items-center justify-between px-4 text-[14px] font-medium lg:hidden"
      >
        {summary}
        <svg aria-hidden viewBox="0 0 16 16" className={cn("size-4 text-muted-foreground transition-transform duration-150", open && "rotate-180")} fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      <div className={cn("border-t border-border p-4 lg:block lg:border-0 lg:p-0", open ? "block" : "hidden")}>{children}</div>
    </div>
  );
}
