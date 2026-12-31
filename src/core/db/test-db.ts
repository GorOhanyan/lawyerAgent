/**
 * Test-only: a migrated in-process Postgres (PGlite + pgvector).
 * Creating a PGlite cluster costs seconds of CPU, so vitest's global setup (test-db.global.ts) builds it once,
 * migrates it and saves a dump; every test database is then loaded from that dump.
 */
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

/** Env var with the path of the dump written by the global setup. */
export const PGLITE_DUMP_ENV = "PGLITE_TEST_DUMP";

export async function createMigratedPglite(): Promise<PGlite> {
  const dump = process.env[PGLITE_DUMP_ENV];
  if (dump) {
    return new PGlite({ extensions: { vector }, loadDataDir: new Blob([await readFile(dump)]) });
  }
  // No global setup (another runner): migrate from scratch.
  const client = new PGlite({ extensions: { vector } });
  await migrate(drizzle(client), { migrationsFolder: "drizzle" });
  return client;
}
