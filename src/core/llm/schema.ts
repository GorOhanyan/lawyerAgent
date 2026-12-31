import { z } from "zod";
import type { JsonSchemaSpec } from "./types";

/** zod -> JSON Schema for structured output. */
export function toJsonSchema(schema: z.ZodType, name = "output"): JsonSchemaSpec & { strict: boolean } {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "output", unrepresentable: "any" }) as Record<
    string,
    unknown
  >;
  delete json.$schema;
  return { name, schema: json, strict: isStrictCompatible(json) };
}

/** OpenAI-style strict mode requires every object to list all properties as required and forbid extras. */
export function isStrictCompatible(node: unknown): boolean {
  if (Array.isArray(node)) return node.every(isStrictCompatible);
  if (!node || typeof node !== "object") return true;
  const n = node as Record<string, unknown>;
  if (n.type === "object" && n.properties) {
    const keys = Object.keys(n.properties as object);
    const req = new Set((n.required as string[] | undefined) ?? []);
    if (n.additionalProperties !== false || keys.some((k) => !req.has(k))) return false;
  }
  return Object.values(n).every(isStrictCompatible);
}

/** Extracts the JSON payload from a model reply (tolerates ```json fences). */
export function extractJson(text: string): unknown {
  const t = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  return JSON.parse(fenced ? fenced[1]! : t);
}
