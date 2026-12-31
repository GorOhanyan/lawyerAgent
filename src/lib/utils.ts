import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** Text link inside running text. */
export const linkClass = "text-primary underline decoration-primary/30 underline-offset-2 hover:decoration-primary";

/** shadcn/ui class name helper. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
