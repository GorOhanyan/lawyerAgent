import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv, requireEnv } from "./env";

const KEYS = ["T27_FROM_FILE", "T27_ALREADY_SET", "T27_BLANK"];
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "vars-"));
});
afterAll(async () => {
  for (const k of KEYS) delete process.env[k];
  await rm(dir, { recursive: true, force: true });
});

describe("loadEnv", () => {
  it("reads the file, keeps variables that are already set", async () => {
    const file = join(dir, "local.vars");
    await writeFile(file, "T27_FROM_FILE=postgres://a:b@h/db\nT27_ALREADY_SET=file\nT27_BLANK=     # comment\n");
    process.env.T27_ALREADY_SET = "shell";
    loadEnv(file);
    expect(process.env.T27_FROM_FILE).toBe("postgres://a:b@h/db");
    expect(process.env.T27_ALREADY_SET).toBe("shell");
    expect(process.env.T27_BLANK).toBe("");
  });

  it("is silent when there is no file, loud when it cannot be read", () => {
    expect(() => loadEnv(join(dir, "absent.vars"))).not.toThrow();
    expect(() => loadEnv(dir)).toThrow();
  });
});

describe("requireEnv", () => {
  it("names every missing or blank variable at once", () => {
    expect(() => requireEnv(["A_URL", "B_KEY", "C_OK"], { B_KEY: "  ", C_OK: "1" })).toThrow(/A_URL, B_KEY.*\.env\.example/);
    expect(() => requireEnv(["C_OK"], { C_OK: "1" })).not.toThrow();
  });
});
