/**
 * Optional embedded mode: DATABASE_URL=pglite://<dir> (e.g. pglite://./data/pglite, pglite://memory for RAM only).
 * PGlite (Postgres in WASM + pgvector) is a devDependency, so it is loaded lazily with require() — a plain
 * postgres:// deployment never touches it. One process at a time may open a data directory; to share it between
 * `pnpm dev` and `pnpm worker`, serve it over the Postgres protocol with `pnpm db:serve`.
 */
import { createRequire } from "node:module";
import type { PGlite } from "@electric-sql/pglite";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "./schema";

const req = createRequire(import.meta.url);

export const PGLITE_PREFIX = "pglite:";

export const isPgliteUrl = (url: string): boolean => url.startsWith(PGLITE_PREFIX);

/** pglite://./data/pglite -> ./data/pglite; pglite:///abs/dir -> /abs/dir; pglite://memory (or empty) -> undefined (RAM). */
export function pgliteDataDir(url: string): string | undefined {
  const dir = url.replace(/^pglite:(\/\/)?/, "");
  return dir === "" || dir === "memory" ? undefined : dir;
}

export interface PgliteHandle {
  client: PGlite;
  db: PgDatabase<PgQueryResultHKT, typeof schema>;
}

export function openPglite(url: string, s: typeof schema): PgliteHandle {
  const { PGlite: Ctor } = req("@electric-sql/pglite") as typeof import("@electric-sql/pglite");
  const { vector } = req("@electric-sql/pglite-pgvector") as typeof import("@electric-sql/pglite-pgvector");
  const { drizzle } = req("drizzle-orm/pglite") as typeof import("drizzle-orm/pglite");
  const client = new Ctor(pgliteDataDir(url), { extensions: { vector } });
  return { client, db: drizzle(client, { schema: s }) as unknown as PgliteHandle["db"] };
}

export async function migratePglite(db: PgliteHandle["db"], migrationsFolder: string): Promise<void> {
  const { migrate } = req("drizzle-orm/pglite/migrator") as typeof import("drizzle-orm/pglite/migrator");
  await migrate(db as never, { migrationsFolder });
}
