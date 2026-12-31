"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Compact filter chip: «Направление · Жилищные споры» that opens a small panel below it. */
export function FilterPopover({
  label,
  value,
  active,
  children,
  align = "left",
  hideLabel = false,
}: {
  label: string;
  value: string;
  active?: boolean;
  children: (close: () => void) => ReactNode;
  align?: "left" | "right";
  /** The value speaks for itself (e.g. a domain name): the label stays for screen readers only. */
  hideLabel?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex h-8 max-w-[16rem] items-center gap-1.5 rounded-md border px-2.5 text-[13px] transition-colors duration-150",
          open ? "border-border-strong bg-raised" : "border-border bg-surface hover:bg-raised",
        )}
      >
        <span className={cn("text-muted-foreground", hideLabel && "sr-only")}>{label}</span>
        <span className={cn("truncate", active ? "text-foreground" : "text-secondary")}>{value}</span>
        <svg aria-hidden viewBox="0 0 16 16" className="size-3.5 shrink-0 text-muted-foreground" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label={label}
          className={cn(
            "absolute top-10 z-40 w-[min(20rem,calc(100vw-2rem))] rounded-xl border border-border bg-surface p-3 shadow-[0_8px_24px_rgb(29_28_25/0.08)]",
            align === "right" ? "right-0" : "left-0",
          )}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
