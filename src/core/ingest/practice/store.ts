import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { getDb, schema } from "@/core/db";
import { getRegistry, type PluginRegistry, type RawDecision } from "@/plugins/registry";
import { chunkText } from "./chunk";
import { contentHash } from "./hash";

const { decisions, chunks } = schema;

/** Any drizzle Postgres database (node-postgres in prod, PGlite in tests). */
export type AnyDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface IngestDeps {
  db?: AnyDb;
  registry?: PluginRegistry;
}

export type DecisionInput = RawDecision & { jurisdiction: string; domain: string; sourceId?: string };

export const depDb = (deps?: IngestDeps): AnyDb => deps?.db ?? (getDb() as AnyDb);
export const depRegistry = (deps?: IngestDeps): PluginRegistry => deps?.registry ?? getRegistry();

/** Court code from the manifest when the adapter did not provide one: the longest namePattern match wins. */
function resolveCourtCode(manifest: ReturnType<PluginRegistry["jurisdiction"]>["manifest"], court: string): string | undefined {
  let best: { code: string; len: number } | undefined;
  for (const c of manifest.courts) {
    for (const p of c.namePatterns ?? []) {
      let m: RegExpExecArray | null = null;
      try {
        m = new RegExp(p, "i").exec(court);
      } catch {
        m = court.toLowerCase().includes(p.toLowerCase()) ? ([p] as unknown as RegExpExecArray) : null;
      }
      if (m && (!best || m[0].length > best.len)) best = { code: c.code, len: m[0].length };
    }
  }
  return best?.code;
}

/**
 * Inserts a decision unless its text is already stored in this domain of the jurisdiction (compared by content hash).
 * A decision that belongs to two domains is stored once in each: search, cards and statistics are all kept per domain.
 * The second row refers to the first one in `metadata.copyOf`.
 * Also writes chunks (same transaction). New decisions start as their own case group; see linkInstances.
 */
export async function upsertDecision(d: DecisionInput, deps?: IngestDeps): Promise<{ id: string; duplicate: boolean }> {
  const db = depDb(deps);
  const { manifest } = depRegistry(deps).jurisdiction(d.jurisdiction);
  const hash = contentHash(d.text);
  const hashInDomain = contentHash(d.text, d.domain);
  const id = randomUUID();
  return db.transaction(async (tx) => {
    const storedCopies = () =>
      tx
        .select({ id: decisions.id, domain: decisions.domain })
        .from(decisions)
        .where(and(eq(decisions.jurisdiction, d.jurisdiction), inArray(decisions.contentHash, [hash, hashInDomain])));
    let copies = await storedCopies();
    let inserted = false;
    // The second attempt is for a parallel import that stored the same text after we looked.
    for (let attempt = 0; attempt < 2 && !inserted; attempt++) {
      const same = copies.find((c) => c.domain === d.domain);
      if (same) return { id: same.id, duplicate: true };
      const original = copies[0];
      const rows = await tx
        .insert(decisions)
        .values({
          id,
          jurisdiction: d.jurisdiction,
          domain: d.domain,
          sourceId: d.sourceId,
          externalId: d.externalId,
          court: d.court,
          courtCode: d.courtCode ?? resolveCourtCode(manifest, d.court),
          instance: d.instance,
          docType: d.docType,
          decisionDate: d.decisionDate,
          caseNumber: d.caseNumber,
          caseNumberNormalized: manifest.caseNumber.normalize(d.caseNumber),
          region: d.region,
          url: d.url,
          text: d.text,
          caseGroupId: id,
          contentHash: original ? hashInDomain : hash,
          metadata: { ...d.metadata, ...(original ? { copyOf: original.id } : {}) },
          ftsConfig: manifest.ftsConfig,
        })
        .onConflictDoNothing({ target: [decisions.jurisdiction, decisions.contentHash] })
        .returning({ id: decisions.id });
      inserted = rows.length > 0;
      if (!inserted) copies = await storedCopies();
    }
    if (!inserted) {
      const same = copies.find((c) => c.domain === d.domain);
      if (!same) throw new Error("upsertDecision: conflict without an existing row");
      return { id: same.id, duplicate: true };
    }
    const spans = chunkText(d.text);
    // Batch the chunk inserts to stay below the bind-parameter limit.
    for (let i = 0; i < spans.length; i += 200) {
      await tx.insert(chunks).values(
        spans.slice(i, i + 200).map((s) => ({
          decisionId: id,
          jurisdiction: d.jurisdiction,
          domain: d.domain,
          ord: s.ord,
          startOffset: s.startOffset,
          endOffset: s.endOffset,
          text: s.text,
          ftsConfig: manifest.ftsConfig,
        })),
      );
    }
    return { id, duplicate: false };
  });
}
