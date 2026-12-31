/** The site with APP_PASSWORD. Started by e2e/run.ts. */
import type { Page } from "@playwright/test";
import { LAND_QUESTION, expect, test } from "./fixtures";

const PASSWORD = process.env.E2E_PASSWORD ?? "";
const bearer = { authorization: `Bearer ${PASSWORD}` };
const listTools = {
  headers: { accept: "application/json, text/event-stream" },
  data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
};

async function login(page: Page, password: string): Promise<void> {
  await page.getByLabel("Пароль").fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
}

test("login returns to the requested page, logout closes the site", async ({ page }) => {
  await page.goto("/cases?d=civil%2Fland");
  await expect(page).toHaveURL(/\/login\?next=/);
  await login(page, "wrong");
  await expect(page.locator("main").getByRole("alert")).toHaveText("Неверный пароль");

  await login(page, PASSWORD);
  await expect(page).toHaveURL(/\/cases\?d=civil(%2F|\/)land$/);
  await expect(page.getByRole("heading", { level: 1, name: "База решений" })).toBeVisible();

  await page.getByRole("button", { name: "Выйти" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
});

test("the API needs the password", async ({ request }) => {
  const chat = { data: { question: LAND_QUESTION } };
  for (const res of [
    await request.post("/api/chat", chat),
    await request.post("/api/chat", { ...chat, headers: { authorization: "Bearer wrong" } }),
    await request.post("/api/mcp", listTools),
  ]) {
    expect(res.status()).toBe(401);
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
  }

  const answer = await request.post("/api/chat", { ...chat, headers: bearer });
  expect(answer.status()).toBe(200);
  expect(await answer.text()).toContain('"type":"final"');
  const tools = await request.post("/api/mcp", { ...listTools, headers: { ...listTools.headers, ...bearer } });
  expect(tools.status()).toBe(200);
  expect((await tools.json()).result.tools.length).toBeGreaterThan(0);
});

test("health is open", async ({ request }) => {
  const res = await request.get("/api/health");
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ status: "ok", db: "ok" });
});

test("the review queue is editable", async ({ page }) => {
  await page.goto("/review");
  await login(page, PASSWORD);
  await expect(page.getByText("Ждут проверки: 2 решения")).toBeVisible();
  await expect(page.getByText("Только просмотр")).toHaveCount(0);
  const card = page.locator("article").first();
  await card.getByLabel("Кто проверил").fill("Тестов");
  await card.getByRole("button", { name: "Подтвердить исход" }).click();
  await expect(page.getByText("Ждут проверки: 1 решение", { exact: true })).toBeVisible();
});
