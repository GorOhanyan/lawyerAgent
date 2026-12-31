/** Shared parts of the specs that e2e/run.ts starts. Every page of a test is watched for console errors. */
import { expect, test as base, type Page } from "@playwright/test";

interface Fixtures {
  /** Console errors a test causes on purpose, e.g. a refused request. */
  expectedErrors: RegExp[];
  watch: void;
}

export const test = base.extend<Fixtures>({
  expectedErrors: async ({}, provide) => provide([]),
  // CSP violations are reported by the browser as console errors too
  watch: [
    async ({ context, expectedErrors }, provide) => {
      const problems: string[] = [];
      context.on("console", (m) => {
        if (m.type() === "error" || /content security policy/i.test(m.text())) problems.push(`${m.page()?.url()}: ${m.text()}`);
      });
      context.on("weberror", (e) => problems.push(`${e.page()?.url()}: ${e.error().stack ?? e.error()}`));
      await provide();
      expect(problems.filter((p) => !expectedErrors.some((re) => re.test(p))), "console errors and CSP violations").toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

export const LAND_QUESTION = "Как суды решают споры об установлении границ земельного участка при увеличении площади?";

export async function ask(page: Page, question: string): Promise<void> {
  await page.locator("#question").fill(question);
  await page.getByRole("button", { name: "Спросить" }).click();
}

export async function shot(page: Page, name: string): Promise<void> {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` });
}

/** A JSON body slightly larger than the given number of kilobytes. */
export const oversized = (kb: number) => ({ question: "а".repeat(kb * 512 + 1) });
