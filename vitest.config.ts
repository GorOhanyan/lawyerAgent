import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    alias: {
      "@/": fileURLToPath(new URL("./src/", import.meta.url)),
      "@eval/": fileURLToPath(new URL("./eval/", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "eval/**/*.test.ts", "tests/**/*.test.ts"],
    // PGlite (Postgres in WASM) is CPU-bound: on a loaded machine or a small CI runner it is many times slower.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    maxWorkers: process.env.CI ? 2 : "50%",
    // Migrates one database and dumps it; test databases load the dump (see src/core/db/test-db.ts).
    globalSetup: ["src/core/db/test-db.global.ts"],
  },
});
