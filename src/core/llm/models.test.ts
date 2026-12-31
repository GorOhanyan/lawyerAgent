import { describe, expect, it, vi } from "vitest";
import { loadModelConfig } from "./models";

const base = {
  LLM_SYNTH_MODEL: "anthropic/synth",
  LLM_EXTRACT_MODEL: "anthropic/extract",
  LLM_COUNCIL_MODELS: "anthropic/a, openai/b ,google/c",
  LLM_CRITIC_MODEL: "openai/critic",
  LLM_DECISION_MODEL: "inception/decide",
};

describe("loadModelConfig", () => {
  it("reads models from env", () => {
    const c = loadModelConfig(base);
    expect(c.council).toEqual(["anthropic/a", "openai/b", "google/c"]);
    expect(c.decisionsApiUrl).toBeNull();
  });
  it("requires 3+ council models from different vendors", () => {
    expect(() => loadModelConfig({ ...base, LLM_COUNCIL_MODELS: "" })).toThrow(/at least 1/);
    expect(() => loadModelConfig({ ...base, LLM_COUNCIL_MODELS: "a/x,a/y,b/z" })).toThrow(/different vendors/);
  });
  it("accepts a single-model council (warns instead of failing)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = loadModelConfig({ ...base, LLM_COUNCIL_MODELS: "z-ai/glm-5.3-flashx-legal" });
    expect(c.council).toEqual(["z-ai/glm-5.3-flashx-legal"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("3+"));
    warn.mockRestore();
  });
  it("accepts a critic from the same vendor as synth (warns instead of failing)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = loadModelConfig({ ...base, LLM_CRITIC_MODEL: "anthropic/critic" });
    expect(c.critic).toBe("anthropic/critic");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cross-vendor"));
    warn.mockRestore();
  });
  it("fails loudly on missing models", () => {
    expect(() => loadModelConfig({})).toThrow(/LLM model config/);
  });
});
