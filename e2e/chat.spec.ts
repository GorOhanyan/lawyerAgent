import { expect, test } from "@playwright/test";

// Spends real LLM money (two answers): run explicitly with E2E_CHAT=1 against a running app.
test.skip(!process.env.E2E_CHAT, "set E2E_CHAT=1 to run the live chat scenario");
test.setTimeout(240_000);

test("chat: question -> footnotes -> sources -> follow-up -> new chat; reload keeps the dialog", async ({ page }) => {
  const shot = (name: string) => (process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/chat-${name}.png`, fullPage: false }) : undefined);
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto("/");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await shot("start");

  await page.locator("#question").fill("Можно ли уточнить границы земельного участка, если площадь увеличивается более чем на 10%?");
  await page.getByRole("button", { name: "Спросить" }).click();
  // the text streams in before the final event
  await expect(page.locator("article").first()).toContainText("Суть", { timeout: 90_000 });
  await shot("streaming");
  await expect(page.getByTestId("sources")).toBeVisible({ timeout: 120_000 });

  const notes = page.locator("article a[data-footnote]");
  expect(await notes.count()).toBeGreaterThan(1);
  // a case is one number: the same href target never carries two different numbers
  const pairs = await notes.evaluateAll((els) => els.map((e) => [e.getAttribute("data-footnote"), (e.getAttribute("href") ?? "").split("?")[0]]));
  const byCase = new Map<string, Set<string>>();
  for (const [n, h] of pairs) byCase.set(h!, (byCase.get(h!) ?? new Set()).add(n!));
  for (const nums of byCase.values()) expect(nums.size).toBe(1);
  await expect(page.locator("article")).not.toContainText("[C1]");

  await page.locator("article h3", { hasText: "Как решают суды" }).scrollIntoViewIfNeeded();
  await shot("answer");

  await page.getByTestId("sources").locator("summary").click();
  await expect(page.getByTestId("sources").locator("li[data-source]").first()).toBeVisible();
  await page.getByTestId("sources").scrollIntoViewIfNeeded();
  await shot("sources");

  const href = await notes.first().getAttribute("href");
  expect(href).toMatch(/^\/cases\/[0-9a-f-]{36}\?o=\d+&l=\d+#quote$/);
  const popup = page.waitForEvent("popup");
  await notes.first().click();
  const tab = await popup;
  await tab.waitForLoadState();
  expect(tab.url()).toContain("/cases/");
  await tab.close();

  await page.locator("#question").fill("А если смежный землепользователь не согласует границы?");
  await page.getByRole("button", { name: "Спросить" }).click();
  await expect(page.locator("article")).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByTestId("sources")).toHaveCount(2, { timeout: 150_000 });

  await page.reload();
  await expect(page.locator("article")).toHaveCount(2);
  await expect(page.getByTestId("sources")).toHaveCount(2);
  await expect(page.locator("article a[data-footnote]").first()).toBeVisible();

  await page.getByRole("button", { name: "Новый чат" }).click();
  await expect(page.locator("article")).toHaveCount(0);
  await page.reload();
  await expect(page.locator("article")).toHaveCount(0);
});
