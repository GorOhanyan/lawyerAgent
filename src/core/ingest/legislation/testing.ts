/** Test helper: in-process Postgres (PGlite + pgvector) with all migrations and a seeded jurisdiction. */
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "@/core/db/schema";
import { createMigratedPglite } from "@/core/db/test-db";
import type { JurisdictionPlugin } from "@/plugins/registry";
import { createRegistry } from "@/plugins/registry";
import type { LegislationDb } from "./persist";

export async function createTestDb(code: string, manifest: { name: string; language: string; ftsConfig: string }) {
  const client = await createMigratedPglite();
  const db = drizzle(client, { schema });
  await db.insert(schema.jurisdictions).values({ code, ...manifest, manifest: {} });
  return { db: db as unknown as LegislationDb, close: () => client.close() };
}

export function testRegistry(code: string, plugin: JurisdictionPlugin) {
  return createRegistry([{ code, plugin }], []);
}
