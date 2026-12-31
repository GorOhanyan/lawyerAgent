/** Vitest global setup: migrate one PGlite database and dump it for createMigratedPglite(). */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMigratedPglite, PGLITE_DUMP_ENV } from "./test-db";

export default async function setup(): Promise<() => Promise<void>> {
  delete process.env[PGLITE_DUMP_ENV];
  const client = await createMigratedPglite();
  const dir = await mkdtemp(join(tmpdir(), "pglite-dump-"));
  const file = join(dir, "migrated.tar");
  const dump = await client.dumpDataDir("none");
  await writeFile(file, Buffer.from(await dump.arrayBuffer()));
  await client.close();
  process.env[PGLITE_DUMP_ENV] = file;
  return () => rm(dir, { recursive: true, force: true });
}
