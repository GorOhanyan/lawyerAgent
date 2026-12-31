import type { Metadata } from "next";
import { hasSession } from "@/app/_lib/session";
import { SiteHeader } from "@/components/site-header";
import "./fonts/fonts.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "lawyerAI — судебная практика", template: "%s · lawyerAI" },
  description: "Справки по судебной практике: сценарии, доли исходов, факторы и дословные цитаты из решений",
};

/** Reading the session also makes every page dynamic, which the per-response CSP nonce needs. */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body className="min-h-screen text-[15px] leading-[1.5] antialiased">
        <SiteHeader signedIn={await hasSession()} />
        {children}
      </body>
    </html>
  );
}
