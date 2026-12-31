/**
 * The invented sample corpus and real data never share a database: its acts and decisions would mix with real ones
 * in search and statistics. Rows of the sample are marked with `metadata.sample`.
 */
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "@/core/db/schema";
import { acts, decisions } from "@/core/db/schema";

export const SAMPLE_MARK = { sample: true } as const;

/** Throws when an import of the given kind would mix the sample with other data. `sample`: the sample is being imported. */
export async function assertNotMixed(db: PgDatabase<PgQueryResultHKT, typeof schema>, sample: boolean): Promise<void> {
  for (const table of [decisions, acts]) {
    const marked = sql`${table.metadata}->>'sample' is not distinct from 'true'`;
    const [other] = await db.select({ id: table.id }).from(table).where(sample ? sql`not (${marked})` : marked).limit(1);
    if (!other) continue;
    throw new Error(
      sample
        ? "Refused: the database already holds decisions or laws that are not the sample corpus. The sample is invented data; load it only into a separate empty database."
        : "Refused: the database holds the invented sample corpus (pnpm ingest:sample). Real data must not be mixed with it: create a new empty database, run pnpm db:migrate and point DATABASE_URL at it.",
    );
  }
}
