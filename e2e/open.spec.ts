/** The site without a password. Started by e2e/run.ts. */
import { MODES, type Calls } from "./fake-openrouter";
import { LAND_QUESTION, ask, expect, oversized, shot, test } from "./fixtures";

const PAGES = [
  { path: "/", heading: "Что говорят суды", name: "home" },
  { path: "/cases", heading: "База решений", name: "cases" },
  { path: "/detailed", heading: "Подробная справка", name: "detailed" },
  { path: "/review", heading: "Проверка разметки", name: "review" },
];

for (const { path, heading, name } of PAGES) {
  test(`page ${path}`, async ({ page }) => {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    expect(res?.headers()["content-security-policy"]).toContain("script-src 'self' 'nonce-");
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await expect(page.getByRole("button", { name: "Выйти" })).toHaveCount(0);
    if (name !== "review") await shot(page, name);
  });
}

test("the case list leads to a case page", async ({ page }) => {
  await page.goto("/cases");
  await expect(page.locator("#results")).toContainText("Все решения: 50");
  await page.locator("section ol h3 a").first().click();
  await expect(page).toHaveURL(/\/cases\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("по делу №");
  await expect(page.locator("article")).toContainText("Суд пришёл к выводу");
  await expect(page.locator("mark")).toHaveCount(0);
});

test("the review queue is read-only", async ({ page }) => {
  await page.goto("/review");
  await expect(page.getByText("Только просмотр: сайт открыт без пароля")).toBeVisible();
  await expect(page.getByText("Ждут проверки: 2 решения")).toBeVisible();
  const controls = page.locator("article form").locator("input:not([type=hidden]), button");
  expect(await controls.count()).toBeGreaterThan(4);
  for (const control of await controls.all()) await expect(control).toBeDisabled();
});

test("chat: answer, footnotes, sources, highlighted quote, reload, new chat", async ({ page }) => {
  await page.goto("/");
  await ask(page, LAND_QUESTION);
  const answer = page.locator("article").first();
  const sources = page.getByTestId("sources");
  await expect(sources).toBeVisible();
  for (const title of ["Суть", "Как решают суды", "Примеры решений", "Нормы", "Мнение и что делать"]) {
    await expect(answer.getByRole("heading", { name: title, exact: true })).toBeVisible();
  }
  await expect(answer).not.toContainText(/\[[CN]\d+\]/);
  await expect(answer.getByRole("note")).toHaveCount(0);
  await shot(page, "answer");

  // an example: its quotation is the text highlighted on the page of the decision
  const example = answer.locator("li", { hasText: "«" }).first();
  // punctuation at its edges is not part of the match
  const quote = /«([^»]+?)[.,;:]*»/.exec(await example.innerText())![1]!;
  const footnote = example.locator("a[data-footnote]").last();
  const href = (await footnote.getAttribute("href"))!;
  expect(href).toMatch(/^\/cases\/[0-9a-f-]{36}\?o=\d+&l=\d+#quote$/);
  const popup = page.waitForEvent("popup");
  await footnote.click();
  const decision = await popup;
  await expect(decision.locator("mark#quote")).toHaveText(quote);
  await decision.close();

  await sources.locator("summary").click();
  const number = await footnote.getAttribute("data-footnote");
  const source = sources.locator(`li[data-source="${number}"] a`);
  await expect(source).toBeVisible();
  expect(await source.getAttribute("href")).toContain(href.split("?")[0]!);

  await ask(page, "А если сосед не согласен с границами участка?");
  await expect(sources).toHaveCount(2);

  await page.reload();
  await expect(page.locator("article")).toHaveCount(2);
  await expect(sources).toHaveCount(2);
  await expect(page.getByText(LAND_QUESTION)).toBeVisible();

  await page.getByRole("button", { name: "Новый чат" }).click();
  await expect(page.locator("article")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator("article")).toHaveCount(0);
});

test("chat: a truncated answer is marked", async ({ page }) => {
  await page.goto("/");
  await ask(page, `${LAND_QUESTION} ${MODES.truncated}`);
  await expect(page.getByRole("note")).toHaveText("Ответ обрезан по лимиту длины и может быть неполным.");
});

test("chat: without embeddings the search goes on by words", async ({ page }) => {
  await page.goto("/");
  await ask(page, `${LAND_QUESTION} ${MODES.embeddings}`);
  await expect(page.getByRole("note")).toHaveText("Поиск по смыслу сейчас недоступен: решения подобраны только по словам запроса.");
  expect(await page.locator("article a[data-footnote]").count()).toBeGreaterThan(0);
});

test("chat: a provider error is readable", async ({ page }) => {
  await page.goto("/");
  await ask(page, `${LAND_QUESTION} ${MODES.error}`);
  await expect(page.locator("article").getByRole("alert")).toHaveText("Не удалось получить ответ, попробуйте ещё раз");
});

test("chat: a stopped answer stops the paid request", async ({ page, request }) => {
  const slowActive = async () => ((await (await request.get(`${process.env.E2E_FAKE_URL}/__calls`)).json()) as Calls).slowActive;
  await page.goto("/");
  await ask(page, `${LAND_QUESTION} ${MODES.slow}`);
  await expect(page.locator("article")).toContainText("Суть");
  expect(await slowActive()).toBe(1);
  await page.getByRole("button", { name: "Остановить" }).click();
  await expect(page.getByRole("button", { name: "Спросить" })).toBeVisible();
  await expect.poll(slowActive).toBe(0);
});

for (const [path, kb] of [["/api/chat", 256], ["/api/mcp", 100]] as const) {
  test(`${path} refuses a body over ${kb} KB`, async ({ request }) => {
    const res = await request.post(path, { data: oversized(kb) });
    expect(res.status()).toBe(413);
    expect(await res.json()).toMatchObject({ error: "payload_too_large", message: `Запрос слишком большой: допустимо до ${kb} КБ.` });
  });
}
