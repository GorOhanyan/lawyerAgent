import { defineConfig } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
// Set by e2e/run.ts, which starts the site itself with a fake model provider.
const fake = Boolean(process.env.E2E_FAKE_URL);

export default defineConfig({
  testDir: "e2e",
  workers: fake ? 1 : undefined,
  // tests and assertions wait only as long as they need to; the margin is for a busy machine
  timeout: fake ? 120_000 : undefined,
  expect: fake ? { timeout: 15_000 } : undefined,
  use: {
    baseURL,
    viewport: { width: 1280, height: 800 },
    screenshot: fake ? "only-on-failure" : "off",
    // An installed browser instead of the revision this Playwright version wants, e.g. one from ~/.cache/ms-playwright.
    launchOptions: { executablePath: process.env.PW_CHROMIUM || undefined },
  },
  projects: fake
    ? ["open", "limits", "password"].map((name) => ({ name, testMatch: `${name}.spec.ts` }))
    : [{ name: "live", testMatch: ["smoke.spec.ts", "chat.spec.ts"] }],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : { command: "pnpm dev", url: baseURL, reuseExistingServer: true, timeout: 120_000 },
});
