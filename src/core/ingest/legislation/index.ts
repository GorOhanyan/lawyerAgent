/**
 * Legislation ingest: adapter -> acts/provisions with revisions (valid_from/valid_to).
 */
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { getDb } from "@/core/db";
import { analyzeTables } from "@/core/db/analyze";
import { syncPlugins } from "@/core/db/sync-plugins";
import { provisions } from "@/core/db/schema";
import { getRegistry, type LegislationSource, type PluginRegistry } from "@/plugins/registry";
import { assertNotMixed, SAMPLE_MARK } from "../sample-guard";
import { findActId, persistAct, touchSource, upsertSource, type ActChanges, type LegislationDb } from "./persist";

export { planRevisions, provisionContentHash } from "./diff";
export type { ActChanges, LegislationDb } from "./persist";

export interface LegislationIngestOptions {
  jurisdiction: string;
  /** Adapter id from the jurisdiction plugin. Required if the jurisdiction has several: some of them use the network. */
  sourceId?: string;
  since?: Date;
  dir?: string;
  limit?: number;
  /** Only read and report: nothing is written, not even the source. */
  dry?: boolean;
  /** The source reads a local copy instead of the original: `sources.last_synced_at` stays as it is. */
  fromCache?: boolean;
  /** The invented sample corpus is being imported: acts are marked and it is refused next to other data. */
  sample?: boolean;
}

/**
 * acts: acts processed; provisions: distinct provision paths processed;
 * revisions: new revision rows written; skipped: incoming revisions that needed no change;
 * changes: what the import changed in each act (acts without changes are not listed).
 */
export interface LegislationIngestStats {
  acts: number;
  provisions: number;
  revisions: number;
  skipped: number;
  errors: { ref: string; error: string }[];
  changes: ActChanges[];
}

/** Injection points (tests use PGlite and a hand-built registry); defaults are the app's DB and registry. */
export interface LegislationDeps {
  db?: LegislationDb;
  registry?: PluginRegistry;
  /** A configured adapter to use instead of the jurisdiction's own one. */
  source?: LegislationSource;
}

/** Imports the acts of one source. Failures are collected in `errors`; if every act fails, the source is not marked as synced. */
export async function ingestLegislation(
  opts: LegislationIngestOptions,
  deps: LegislationDeps = {},
): Promise<LegislationIngestStats> {
  const db = deps.db ?? getDb();
  const registry = deps.registry ?? getRegistry();
  const plugin = registry.jurisdiction(opts.jurisdiction);
  const source = deps.source ?? pickSource(plugin.legislation, opts);
  if (!opts.dry) {
    // an empty database has no rows of the jurisdiction yet, which the source and the acts refer to
    await syncPlugins(db as never, registry);
    await assertNotMixed(db, opts.sample ?? false);
  }

  const stats: LegislationIngestStats = { acts: 0, provisions: 0, revisions: 0, skipped: 0, errors: [], changes: [] };
  const syncOpts = { since: opts.since, dir: opts.dir, limit: opts.limit };
  let remaining = opts.limit ?? Infinity;
  try {
    const sourceId = opts.dry ? null : await upsertSource(db, opts.jurisdiction, source);
    for await (const act of source.fetchActs(syncOpts)) {
      if (remaining-- <= 0) break;
      try {
        const s = await persistAct({
          db,
          jurisdiction: opts.jurisdiction,
          ftsConfig: plugin.manifest.ftsConfig,
          sourceId,
          source,
          act: opts.sample ? { ...act, metadata: { ...act.metadata, ...SAMPLE_MARK } } : act,
          opts: syncOpts,
          dry: opts.dry,
        });
        stats.acts++;
        stats.provisions += s.paths;
        stats.revisions += s.inserted;
        stats.skipped += s.unchanged;
        const { newRevisions, textChanged, datesChanged, removed } = s.changes;
        if (newRevisions + textChanged + datesChanged + removed > 0) stats.changes.push(s.changes);
      } catch (err) {
        stats.errors.push({ ref: `${source.id}:${act.externalId}`, error: errorMessage(err) });
      }
    }
    if (sourceId && stats.changes.length > 0) await analyzeTables(db, ["acts", "provisions"]);
    if (sourceId && !opts.fromCache && (stats.acts > 0 || stats.errors.length === 0)) await touchSource(db, sourceId);
  } catch (err) {
    // Adapter-level failure: unreadable folder, no network.
    stats.errors.push({ ref: source.id, error: errorMessage(err) });
  }
  return stats;
}

function pickSource(sources: LegislationSource[], opts: LegislationIngestOptions): LegislationSource {
  const available = sources.map((s) => s.id).join(", ") || "none";
  if (!opts.sourceId && sources.length !== 1) {
    throw new Error(`Choose a legislation source of "${opts.jurisdiction}" (--source): ${available}`);
  }
  const source = opts.sourceId ? sources.find((s) => s.id === opts.sourceId) : sources[0];
  if (!source) throw new Error(`Unknown legislation source "${opts.jurisdiction}/${opts.sourceId}"; available: ${available}`);
  return source;
}

/**
 * Provision revision in force at `date` (valid_from <= date < valid_to).
 * `actId` is acts.id (uuid) or the source's external id. `changedSince`: a later revision exists.
 */
export async function resolveProvision(
  args: { jurisdiction: string; actId: string; path: string; date: string },
  deps: Pick<LegislationDeps, "db"> = {},
): Promise<{ provisionId: string; changedSince: boolean } | null> {
  const db = deps.db ?? getDb();
  const actId = await findActId(db, args.jurisdiction, args.actId);
  if (!actId) return null;
  const base = and(
    eq(provisions.jurisdiction, args.jurisdiction),
    eq(provisions.actId, actId),
    eq(provisions.path, args.path),
  );
  const [row] = await db
    .select({ id: provisions.id })
    .from(provisions)
    .where(
      and(base, lte(provisions.validFrom, args.date), or(isNull(provisions.validTo), gt(provisions.validTo, args.date))),
    )
    .limit(1);
  if (!row) return null;
  const [later] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(provisions)
    .where(and(base, gt(provisions.validFrom, args.date)));
  return { provisionId: row.id, changedSince: (later?.n ?? 0) > 0 };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
