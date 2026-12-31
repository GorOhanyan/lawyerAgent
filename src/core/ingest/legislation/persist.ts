import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { LegislationSource, RawAct, RawProvisionRevision, SyncOptions } from "@/plugins/registry";
import { acts, cardProvisions, caseCards, provisions, sources } from "@/core/db/schema";
import type * as schema from "@/core/db/schema";
import { planRevisions, type NewRevision, type StoredRevision } from "./diff";

/** Any drizzle Postgres database (node-postgres in prod, PGlite in tests). */
export type LegislationDb = PgDatabase<PgQueryResultHKT, typeof schema>;

/** What an import changes in one act. "Articles" are whole top-level provisions: the units that get an embedding. */
export interface ActChanges {
  act: string;
  newRevisions: number;
  /** Stored revisions whose text or heading was replaced (the row and its id stay). */
  textChanged: number;
  /** Stored revisions of which only the period of validity changed. */
  datesChanged: number;
  /** Stored revisions deleted because the source has one unchanged wording over their start. */
  removed: number;
  /** Articles with a replaced text in any revision, and the characters they gained and lost by that. */
  articlesChanged: number;
  charsAdded: number;
  charsRemoved: number;
  /** Embeddings dropped because the text they were computed from has changed. */
  embeddingsReset: number;
  /** Articles in force that have no embedding after the import. */
  articlesToEmbed: number;
}

export interface ActPersistStats {
  paths: number;
  inserted: number;
  unchanged: number;
  changes: ActChanges;
}

/** Rows per insert: 11 bind parameters each, far below the 65535 a statement may have. */
const INSERT_BATCH = 500;

const isArticle = (path: string) => !path.includes("/");

export async function upsertSource(
  db: LegislationDb,
  jurisdiction: string,
  source: LegislationSource,
): Promise<string> {
  const [row] = await db
    .insert(sources)
    .values({ jurisdiction, kind: "legislation", code: source.id, name: source.name })
    .onConflictDoUpdate({
      target: [sources.jurisdiction, sources.kind, sources.code],
      set: { name: source.name },
    })
    .returning({ id: sources.id });
  return row!.id;
}

export async function touchSource(db: LegislationDb, sourceId: string): Promise<void> {
  await db.update(sources).set({ lastSyncedAt: new Date() }).where(eq(sources.id, sourceId));
}

/** Persists one act and all its revisions in a single transaction; with `dry` only computes the changes. */
export async function persistAct(args: {
  db: LegislationDb;
  jurisdiction: string;
  ftsConfig: string;
  /** null only in a dry run. */
  sourceId: string | null;
  source: LegislationSource;
  act: RawAct;
  opts?: SyncOptions;
  dry?: boolean;
}): Promise<ActPersistStats> {
  const { db, jurisdiction, ftsConfig, sourceId, source, act, opts, dry } = args;
  // Collect first: a failing adapter must not leave a half-written act.
  const revisions: RawProvisionRevision[] = [];
  for await (const rev of source.fetchRevisions(act, opts)) revisions.push(rev);

  return db.transaction(async (tx) => {
    const actId = dry ? await findActId(tx, jurisdiction, act.externalId) : await upsertAct(tx, jurisdiction, sourceId, act);

    const byPath = new Map<string, RawProvisionRevision[]>();
    for (const rev of revisions) {
      const list = byPath.get(rev.path);
      if (list) list.push(rev);
      else byPath.set(rev.path, [rev]);
    }

    const existingRows = actId
      ? await tx
          .select({
            id: provisions.id,
            path: provisions.path,
            validFrom: provisions.validFrom,
            validTo: provisions.validTo,
            contentHash: provisions.contentHash,
            chars: sql<number>`length(${provisions.text})`,
            embedded: sql<boolean>`${provisions.embedding} is not null`,
          })
          .from(provisions)
          .where(eq(provisions.actId, actId))
      : [];
    const byId = new Map(existingRows.map((r) => [r.id, { ...r }]));
    const stored = new Map<string, StoredRevision[]>();
    for (const r of existingRows) {
      const list = stored.get(r.path);
      if (list) list.push(r);
      else stored.set(r.path, [r]);
    }

    const changes: ActChanges = {
      act: act.externalId,
      newRevisions: 0,
      textChanged: 0,
      datesChanged: 0,
      removed: 0,
      articlesChanged: 0,
      charsAdded: 0,
      charsRemoved: 0,
      embeddingsReset: 0,
      articlesToEmbed: 0,
    };
    let unchanged = 0;
    const inserts: NewRevision[] = [];
    const removals: { id: string; path: string; replacedBy: string }[] = [];
    for (const [path, incoming] of byPath) {
      const plan = planRevisions(stored.get(path) ?? [], incoming);
      unchanged += plan.unchanged;
      let articleChanged = false;
      // Close superseded revisions before opening new ones (valid ranges never overlap).
      for (const u of plan.updates) {
        const row = byId.get(u.id)!;
        if (u.set.validTo !== undefined) row.validTo = u.set.validTo;
        if (u.set.text === undefined) changes.datesChanged++;
        else {
          changes.textChanged++;
          if (row.embedded) changes.embeddingsReset++;
          row.embedded = false;
          if (isArticle(path)) {
            articleChanged = true;
            const grown = u.set.text.length - row.chars;
            if (grown > 0) changes.charsAdded += grown;
            else changes.charsRemoved -= grown;
          }
        }
        // an embedding of the old text would keep the article findable by words it no longer has
        const set = u.set.text === undefined ? u.set : { ...u.set, embedding: null };
        if (!dry) await tx.update(provisions).set(set).where(eq(provisions.id, u.id));
      }
      if (articleChanged) changes.articlesChanged++;
      for (const { id, replacedBy } of plan.removals) {
        byId.delete(id);
        removals.push({ id, path, replacedBy });
      }
      for (const ins of plan.inserts) {
        if (isArticle(path) && ins.validTo === null) changes.articlesToEmbed++;
        inserts.push(ins);
      }
    }
    changes.newRevisions = inserts.length;
    changes.removed = removals.length;
    if (!dry) {
      // Every superseded revision is closed by now. Removals come last: they look up the row that replaces theirs.
      for (let i = 0; i < inserts.length; i += INSERT_BATCH) {
        await tx.insert(provisions).values(
          inserts.slice(i, i + INSERT_BATCH).map((ins) => ({
            actId: actId!,
            jurisdiction,
            path: ins.path,
            label: ins.label,
            heading: ins.heading,
            text: ins.text,
            validFrom: ins.validFrom,
            validTo: ins.validTo,
            revisionRef: ins.revisionRef,
            contentHash: ins.contentHash,
            ftsConfig,
          })),
        );
      }
      for (const r of removals) await replaceRevision(tx, r.id, { actId: actId!, path: r.path, validFrom: r.replacedBy });
    }
    for (const row of byId.values()) {
      if (isArticle(row.path) && row.validTo === null && !row.embedded) changes.articlesToEmbed++;
    }
    return { paths: byPath.size, inserted: changes.newRevisions, unchanged, changes };
  });
}

/** Deletes a revision after moving the norms of the cards that refer to it to another revision of the same provision. */
async function replaceRevision(tx: LegislationDb, id: string, by: { actId: string; path: string; validFrom: string }): Promise<void> {
  const [target] = await tx
    .select({ id: provisions.id })
    .from(provisions)
    .where(and(eq(provisions.actId, by.actId), eq(provisions.path, by.path), eq(provisions.validFrom, by.validFrom)));
  if (!target) throw new Error(`no revision of ${by.path} starts at ${by.validFrom}`);
  const links = await tx
    .update(cardProvisions)
    .set({ provisionId: target.id })
    .where(eq(cardProvisions.provisionId, id))
    .returning({ cardId: cardProvisions.cardId });
  const cardIds = [...new Set(links.map((l) => l.cardId))];
  if (cardIds.length) {
    const copy = sql`${caseCards.data}->'provisions'`;
    await tx
      .update(caseCards)
      .set({ data: sql`jsonb_set(${caseCards.data}, '{provisions}', replace((${copy})::text, ${id}::text, ${target.id}::text)::jsonb)` })
      .where(and(inArray(caseCards.id, cardIds), sql`${copy} is not null`));
  }
  await tx.delete(provisions).where(eq(provisions.id, id));
}

/** Writes the act only if something in it differs, so that repeating an import changes nothing. */
async function upsertAct(tx: LegislationDb, jurisdiction: string, sourceId: string | null, act: RawAct): Promise<string> {
  const values = {
    sourceId,
    kind: act.kind,
    title: act.title,
    shortTitle: act.shortTitle ?? null,
    number: act.number ?? null,
    adoptedAt: act.adoptedAt ?? null,
    url: act.url ?? null,
    metadata: act.metadata ?? {},
  };
  const [written] = await tx
    .insert(acts)
    .values({ jurisdiction, externalId: act.externalId, ...values })
    .onConflictDoUpdate({
      target: [acts.jurisdiction, acts.externalId],
      set: { ...values, updatedAt: sql`now()` },
      setWhere: sql`(${acts.sourceId}, ${acts.kind}, ${acts.title}, ${acts.shortTitle}, ${acts.number}, ${acts.adoptedAt}, ${acts.url}, ${acts.metadata})
        is distinct from (excluded.source_id, excluded.kind, excluded.title, excluded.short_title, excluded.number, excluded.adopted_at, excluded.url, excluded.metadata)`,
    })
    .returning({ id: acts.id });
  return written?.id ?? (await findActId(tx, jurisdiction, act.externalId))!;
}

export async function findActId(
  db: LegislationDb,
  jurisdiction: string,
  actRef: string,
): Promise<string | null> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actRef);
  const [row] = await db
    .select({ id: acts.id })
    .from(acts)
    .where(
      and(eq(acts.jurisdiction, jurisdiction), isUuid ? eq(acts.id, actRef) : eq(acts.externalId, actRef)),
    )
    .limit(1);
  return row?.id ?? null;
}
