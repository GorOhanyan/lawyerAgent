/** The golden-set validator (eval/golden/validate.mjs) is part of `pnpm test`: its own self-test and the YAML files. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const script = fileURLToPath(new URL("./golden/validate.mjs", import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

describe("eval/golden/validate.mjs", () => {
  it("accepts the labels eval reads from a lawyer", async () => {
    const validator = (await import(pathToFileURL(script).href)) as { validateSchema(schema: unknown, doc: unknown): string[] };
    const read = (name: string) => readFileSync(new URL(`./golden/${name}`, import.meta.url), "utf8");
    const doc = parse(read("civil-land.yaml")) as { questions: Record<string, unknown>[] };
    Object.assign(doc.questions[0]!, { relevant_case_ids: ["case-1"], case_outcomes: { "case-1": "granted" } });
    expect(validator.validateSchema(JSON.parse(read("schema.json")), doc)).toEqual([]);
  });

  it("--self-test: every parser/validator check passes", () => {
    const r = run("--self-test");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const m = /(\d+)\/(\d+) тестов прошло/.exec(r.stdout);
    expect(m, r.stdout).not.toBeNull();
    expect(Number(m![2])).toBeGreaterThan(0);
    expect(m![1]).toBe(m![2]);
  });

  it("the golden YAML files validate against the schema", () => {
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Итого вопросов: \d+/);
  });
});
