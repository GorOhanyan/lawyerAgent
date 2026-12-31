/**
 * Pure revision diff: merges incoming revisions of ONE provision path into its stored timeline.
 *
 * Rules (valid_from <= d < valid_to):
 *  - same valid_from already stored: refresh in place only if the content hash (or explicit valid_to) changed;
 *  - new valid_from whose text equals the revision in force at that date: skipped (unchanged provision);
 *  - otherwise a new revision is opened and the revision it supersedes is closed at the new valid_from;
 *  - a new revision inserted before later stored ones ends where the next one starts;
 *  - an incoming revision with an explicit period says that the wording did not change within it. Stored revisions that
 *    start inside the period come from an older reading of the source: one with the same text is extended back to the
 *    start of the period (its id stays valid), the others are removed.
 * Running the same input twice yields an empty plan (idempotent).
 */
import { createHash } from "node:crypto";
import type { RawProvisionRevision } from "@/plugins/registry";

export interface StoredRevision {
  id: string;
  validFrom: string;
  validTo: string | null;
  contentHash: string;
}

export interface NewRevision extends RawProvisionRevision {
  contentHash: string;
  validTo: string | null;
}

export interface RevisionUpdate {
  id: string;
  set: Partial<{
    validFrom: string;
    validTo: string | null;
    label: string;
    heading: string | null;
    text: string;
    revisionRef: string | null;
    contentHash: string;
  }>;
}

export interface RevisionPlan {
  inserts: NewRevision[];
  updates: RevisionUpdate[];
  /** Stored revisions to delete; what refers to them belongs to the revision that starts at `replacedBy`. */
  removals: { id: string; replacedBy: string }[];
  /** Incoming revisions that required no change. */
  unchanged: number;
}

export function normalizeProvisionText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function provisionContentHash(heading: string | undefined | null, text: string): string {
  return createHash("sha256")
    .update(normalizeProvisionText(heading ?? ""))
    .update("\n")
    .update(normalizeProvisionText(text))
    .digest("hex");
}

interface TimelineEntry {
  id: string | null;
  validFrom: string;
  validTo: string | null;
  contentHash: string;
}

export function planRevisions(stored: StoredRevision[], incoming: RawProvisionRevision[]): RevisionPlan {
  let timeline: TimelineEntry[] = stored.map((s) => ({ id: s.id, validFrom: s.validFrom, validTo: s.validTo, contentHash: s.contentHash }));
  const inserts: NewRevision[] = [];
  const insertEntries = new Map<TimelineEntry, NewRevision>();
  const updates = new Map<string, RevisionUpdate>();
  let unchanged = 0;

  const touch = (id: string, set: RevisionUpdate["set"]) => {
    const u = updates.get(id) ?? { id, set: {} };
    Object.assign(u.set, set);
    updates.set(id, u);
  };
  const setValidTo = (entry: TimelineEntry, validTo: string | null) => {
    entry.validTo = validTo;
    const pending = insertEntries.get(entry);
    if (pending) pending.validTo = validTo;
    else if (entry.id) touch(entry.id, { validTo });
  };

  const ordered = [...incoming].sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  const removals: RevisionPlan["removals"] = [];
  for (const rev of ordered) {
    if (rev.validTo === undefined) continue;
    const { validFrom, validTo } = rev;
    const hash = provisionContentHash(rev.heading, rev.text);
    const inside = timeline.filter((e) => e.validFrom > validFrom && (validTo === null || e.validFrom < validTo));
    const extended = timeline.some((e) => e.validFrom === validFrom) ? undefined : inside.find((e) => e.contentHash === hash);
    if (extended) {
      extended.validFrom = validFrom;
      touch(extended.id!, { validFrom });
    }
    const obsolete = inside.filter((e) => e !== extended);
    timeline = timeline.filter((e) => !obsolete.includes(e));
    for (const e of obsolete) removals.push({ id: e.id!, replacedBy: validFrom });
  }

  for (const rev of ordered) {
    const hash = provisionContentHash(rev.heading, rev.text);
    timeline.sort((a, b) => a.validFrom.localeCompare(b.validFrom));
    const exact = timeline.find((e) => e.validFrom === rev.validFrom);
    if (exact) {
      let changed = false;
      if (exact.contentHash !== hash) {
        changed = true;
        exact.contentHash = hash;
        const pending = insertEntries.get(exact);
        if (pending) Object.assign(pending, { ...rev, contentHash: hash, validTo: pending.validTo });
        else if (exact.id)
          touch(exact.id, { label: rev.label, heading: rev.heading ?? null, text: rev.text, revisionRef: rev.revisionRef ?? null, contentHash: hash });
      }
      if (rev.validTo !== undefined && rev.validTo !== exact.validTo) {
        changed = true;
        setValidTo(exact, rev.validTo);
      }
      if (!changed) unchanged++;
      continue;
    }

    const prev = [...timeline].reverse().find((e) => e.validFrom < rev.validFrom);
    const next = timeline.find((e) => e.validFrom > rev.validFrom);
    const prevCovers = prev !== undefined && (prev.validTo === null || prev.validTo > rev.validFrom);
    if (prev && prevCovers && prev.contentHash === hash) {
      unchanged++;
      continue;
    }
    if (prev && prevCovers) setValidTo(prev, rev.validFrom);

    let validTo = rev.validTo ?? next?.validFrom ?? null;
    if (validTo !== null && validTo <= rev.validFrom) validTo = next?.validFrom ?? null;
    const entry: TimelineEntry = { id: null, validFrom: rev.validFrom, validTo, contentHash: hash };
    const created: NewRevision = { ...rev, contentHash: hash, validTo };
    timeline.push(entry);
    insertEntries.set(entry, created);
    inserts.push(created);
  }

  return { inserts, updates: [...updates.values()], removals, unchanged };
}
