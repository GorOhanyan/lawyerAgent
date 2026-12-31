import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { isPgliteUrl, openPglite, type PgliteHandle } from "./pglite";
import * as schema from "./schema";

export { schema };
export type Db = NodePgDatabase<typeof schema>;

interface Connection {
  db: Db;
  pool?: pg.Pool;
  embedded?: PgliteHandle;
}

// Next.js bundles routes and server actions separately, so one process runs several copies of this module. Two PGlite
// instances on one folder lose writes and corrupt it: the connection lives on globalThis, not in module variables.
const KEY = Symbol.for("lawyerai.database");
const store = globalThis as unknown as Record<symbol, Connection | undefined>;

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (see .env.example)");
  return url;
}

function connect(): Connection {
  const url = databaseUrl();
  if (isPgliteUrl(url)) {
    const embedded = openPglite(url, schema);
    return { db: embedded.db as unknown as Db, embedded };
  }
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.DB_POOL_MAX ?? 10) });
  // an idle connection that breaks emits "error"; without a listener it would end the process
  pool.on("error", (err) => console.error("database connection lost:", err.message));
  return { db: drizzle(pool, { schema }), pool };
}

/**
 * Lazily created connection, one per process; safe to import from route handlers and the worker.
 * DATABASE_URL=pglite://<dir> switches to embedded PGlite (see pglite.ts); the returned object is the same
 * drizzle Postgres API, so callers do not care.
 */
export function getDb(): Db {
  return (store[KEY] ??= connect()).db;
}

/** Rows of a raw `db.execute(sql...)`; the shape is the same for node-postgres and PGlite. */
export const rowsOf = <T = Record<string, unknown>>(res: unknown): T[] => (res as { rows: T[] }).rows;

/** Closes the connection of the whole process; the next getDb() opens a new one. */
export async function closeDb(): Promise<void> {
  const connection = store[KEY];
  await connection?.pool?.end();
  await connection?.embedded?.client.close();
  store[KEY] = undefined;
}
