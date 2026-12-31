/**
 * Practice ingest: adapter -> parse (DOCX/PDF/RTF/HTML) -> dedup -> decisions/chunks -> link instances.
 * OCR of scans is out of scope: parseDocument throws ScanDocumentError for documents without a text layer.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/core/db";
import { analyzeTables } from "@/core/db/analyze";
import { syncPlugins } from "@/core/db/sync-plugins";
import { getRegistry, type PracticeRef, type RawDecision } from "@/plugins/registry";
import { assertNotMixed, SAMPLE_MARK } from "../sample-guard";
import { linkInstances } from "./link";
import { upsertDecision, type AnyDb, type IngestDeps } from "./store";

export { chunkText } from "./chunk";
export { contentHash } from "./hash";
export { decodeText, parseDocument, ScanDocumentError } from "./parse";
export { normalizeText } from "./text";
export { linkInstances } from "./link";
export { regroup, type RegroupReport } from "./regroup";
export { upsertDecision } from "./store";
export type { AnyDb, IngestDeps } from "./store";

export interface PracticeIngestOptions {
  jurisdiction: string;
  domain: string;
  sourceId?: string;
  since?: Date;
  dir?: string;
  limit?: number;
  /** The invented sample corpus is being imported: rows are marked and it is refused next to other data. */
  sample?: boolean;
}

export interface PracticeIngestStats {
  fetched: number;
  inserted: number;
  duplicates: number;
  linkedGroups: number;
  errors: { ref: string; error: string }[];
}

export type { ChunkSpan, DocumentFormat } from "./types";

const DEFAULT_SOURCE = "files";

async function ensureSourceRow(db: AnyDb, jurisdiction: string, code: string, name: string): Promise<string> {
  const { sources } = schema;
  const [row] = await db
    .insert(sources)
    .values({ jurisdiction, kind: "practice", code, name })
    .onConflictDoNothing({ target: [sources.jurisdiction, sources.kind, sources.code] })
    .returning({ id: sources.id });
  if (row) return row.id;
  const [existing] = await db
    .select({ id: sources.id })
    .from(sources)
    .where(and(eq(sources.jurisdiction, jurisdiction), eq(sources.kind, "practice"), eq(sources.code, code)));
  return existing!.id;
}

/**
 * Pulls decisions from a practice source of the jurisdiction (default: "files", needs `dir`),
 * stores them (dedup by content hash) and links instances of the same dispute.
 * One failing document does not stop the run: it is reported in `errors`. If every document fails, the
 * source is not marked as synced.
 * A failing listing (no folder, no connection) throws.
 */
export async function ingestPractice(opts: PracticeIngestOptions, deps?: IngestDeps): Promise<PracticeIngestStats> {
  const registry = deps?.registry ?? getRegistry();
  const db: AnyDb = deps?.db ?? (getDb() as AnyDb);
  const source = registry.practiceSource(opts.jurisdiction, opts.sourceId ?? DEFAULT_SOURCE);
  registry.domain(opts.domain);
  await syncPlugins(db as never, registry);
  await assertNotMixed(db, opts.sample ?? false);
  const sourceId = await ensureSourceRow(db, opts.jurisdiction, source.id, source.name);

  const stats: PracticeIngestStats = { fetched: 0, inserted: 0, duplicates: 0, linkedGroups: 0, errors: [] };
  const touched: string[] = [];
  const refLabel = (ref: PracticeRef) => ref.externalId;
  const limit = opts.limit ?? Infinity;

  const list = source.list({ since: opts.since, dir: opts.dir, limit: opts.limit, domain: opts.domain });
  try {
    for await (const ref of list) {
      if (stats.fetched >= limit) break;
      stats.fetched++;
      try {
        const raw: RawDecision = await source.fetch(ref);
        const res = await upsertDecision(
          { ...raw, ...(opts.sample ? { metadata: { ...raw.metadata, ...SAMPLE_MARK } } : {}), jurisdiction: opts.jurisdiction, domain: opts.domain, sourceId },
          { db, registry },
        );
        touched.push(res.id);
        if (res.duplicate) stats.duplicates++;
        else stats.inserted++;
      } catch (err) {
        stats.errors.push({ ref: refLabel(ref), error: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    // also when the listing breaks off half-way (the error is rethrown): what is stored must not stay unlinked
    if (touched.length > 0) {
      stats.linkedGroups = (await linkInstances({ jurisdiction: opts.jurisdiction, decisionIds: touched }, { db, registry })).groups;
    }
  }
  if (stats.inserted > 0) await analyzeTables(db, ["decisions", "chunks"]);
  if (touched.length > 0 || stats.errors.length === 0) {
    await db.update(schema.sources).set({ lastSyncedAt: new Date() }).where(eq(schema.sources.id, sourceId));
  }
  return stats;
}
