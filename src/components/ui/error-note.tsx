import type { ReactNode } from "react";

export function ErrorNote({ children }: { children: ReactNode }) {
  return <p role="alert" className="rounded-lg border border-danger/25 bg-danger/5 px-4 py-3 text-[14px] text-danger">{children}</p>;
}
