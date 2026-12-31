/** Text normalization shared by parsing (stable plain text) and hashing (whitespace-insensitive identity). */

const INVISIBLE = /[­​-‍⁠﻿]/g;
const HSPACE = /[^\S\n]+/g; // any whitespace except newline (includes nbsp, tabs, thin spaces)

/**
 * Canonical plain text: NFC, LF line endings, no invisible characters, single spaces,
 * trimmed lines, at most one blank line in a row. Idempotent.
 * Quote offsets are computed against this form (decisions.text).
 */
export function normalizeText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n?|\u2028|\u2029|\f|\v/g, "\n")
    .replace(INVISIBLE, "")
    .replace(HSPACE, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Aggressive form for identity: all whitespace runs -> one space, case-folded, ё -> е. */
export function hashableText(text: string): string {
  return text
    .normalize("NFC")
    .replace(INVISIBLE, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е");
}
