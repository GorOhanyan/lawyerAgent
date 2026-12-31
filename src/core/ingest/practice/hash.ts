import { createHash } from "node:crypto";
import { hashableText } from "./text";

/**
 * sha256 of normalized text, used as decisions.content_hash. Insensitive to whitespace, line breaks, case, ё/е.
 * The hash is unique in a jurisdiction, so the copy of a decision in a second domain adds its `domain` to the hash.
 */
export function contentHash(text: string, domain?: string): string {
  const hash = createHash("sha256");
  if (domain) hash.update(`${domain}\n`, "utf8");
  return hash.update(hashableText(text), "utf8").digest("hex");
}
