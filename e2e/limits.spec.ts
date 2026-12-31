/** The site with RATE_LIMIT_PER_MINUTE=1. Started by e2e/run.ts. */
import { LAND_QUESTION, ask, expect, test } from "./fixtures";

const MESSAGE = "Слишком много вопросов подряд. Подождите минуту и повторите.";

// the browser itself reports every refused request
test.use({ expectedErrors: [/status of 429/] });

test("the second question within a minute is refused", async ({ page, request }) => {
  const question = { question: LAND_QUESTION };
  const first = await request.post("/api/chat", { data: question });
  expect(first.status()).toBe(200);
  expect(await first.text()).toContain('"type":"final"');

  const second = await request.post("/api/chat", { data: question });
  expect(second.status()).toBe(429);
  expect(Number(second.headers()["retry-after"])).toBeGreaterThan(0);
  expect(await second.json()).toEqual({ error: "rate_limited", message: MESSAGE });

  await page.goto("/");
  await ask(page, LAND_QUESTION);
  await expect(page.locator("article").getByRole("alert")).toHaveText(MESSAGE);
});
