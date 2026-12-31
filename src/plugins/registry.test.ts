import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { NotImplementedError } from "@/core/errors";
import { createRegistry, getRegistry, type JurisdictionPlugin } from "./registry";

describe("plugin registry", () => {
  it("autoloads ru and civil/land", () => {
    const r = getRegistry();
    const ru = r.jurisdiction("ru");
    expect(ru.manifest.ftsConfig).toBe("russian");
    expect(ru.manifest.courts.map((c) => c.instance)).toContain("cassation");
    expect(ru.manifest.caseNumber.normalize(" a40-123/2023 ")).toBe("А40-123/2023");
    const land = r.domain("civil/land");
    expect(land.area).toBe("civil");
    expect(land.outcomes.outcomes.map((o) => o.code)).toContain("denied");
    expect(land.taxonomy.topics.length).toBeGreaterThan(0);
    expect(land.cardSchema.shape).toHaveProperty("area_discrepancy_pct");
  });

  it("generated.ts is up to date", () => {
    expect(() => execFileSync("pnpm", ["-s", "plugins:gen", "--check"], { stdio: "pipe" })).not.toThrow();
  });

  it("rejects mismatched codes and invalid yaml", () => {
    const plugin = { manifest: { code: "zz" }, legislation: [], practice: [] } as unknown as JurisdictionPlugin;
    expect(() => createRegistry([{ code: "xx", plugin }], [])).toThrow(/manifest.code/);
    const definition = { slug: "a/b", name: "x", cardSchema: z.object({}), prompts: { extract: "" } };
    expect(() => createRegistry([], [{ slug: "a/b", definition, taxonomy: {}, outcomes: {} }])).toThrow();
  });

  it("unfinished sources throw NotImplemented", async () => {
    vi.stubEnv("PRACTICE_SUDRF_ENABLED", "true");
    try {
      const src = getRegistry().practiceSource("ru", "sudrf");
      await expect(src.fetch({ externalId: "1" })).rejects.toBeInstanceOf(NotImplementedError);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
