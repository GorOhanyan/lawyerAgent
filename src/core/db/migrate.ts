/** `pnpm db:migrate`: applies drizzle/ migrations to DATABASE_URL (postgres:// or pglite://<dir>). */
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadEnv } from "@/core/env";
import { closeDb, databaseUrl, getDb } from "./index";
import { isPgliteUrl, migratePglite } from "./pglite";

async function main() {
  loadEnv();
  const db = getDb();
  if (isPgliteUrl(databaseUrl())) await migratePglite(db as never, "drizzle");
  else await migrate(db, { migrationsFolder: "drizzle" });
  console.log("migrations applied");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(closeDb);
