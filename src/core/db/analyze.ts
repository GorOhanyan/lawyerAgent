/**
 * Planner statistics. A full Postgres collects them by itself (autovacuum); the embedded PGlite has no background
 * processes, so without an explicit ANALYZE it plans every search blind.
 */
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

/** Tables read by search. */
const SEARCH_TABLES = ["acts", "provisions", "decisions", "chunks"] as const;
export type SearchTable = (typeof SEARCH_TABLES)[number];

export async function analyzeTables(
  db: Pick<PgDatabase<PgQueryResultHKT>, "execute">,
  tables: readonly SearchTable[] = SEARCH_TABLES,
): Promise<void> {
  for (const table of tables) await db.execute(sql`analyze ${sql.identifier(table)}`);
}
