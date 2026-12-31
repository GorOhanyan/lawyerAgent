import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it(".env.example has no comments after values: docker compose would read one after an empty value as the value", () => {
  const bad = readFileSync(".env.example", "utf8").split("\n").filter((line) => /^\w+=.*\s#/.test(line));
  expect(bad).toEqual([]);
});
