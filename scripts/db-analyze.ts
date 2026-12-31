/**
 * Refreshes planner statistics of the search tables. Run it after a bulk import:
 *
 *   pnpm db:analyze
 */
import { closeDb, getDb } from "@/core/db";
import { analyzeTables } from "@/core/db/analyze";
import { loadEnv } from "@/core/env";

loadEnv();
const started = Date.now();
analyzeTables(getDb())
  .then(() => console.log(`statistics updated in ${((Date.now() - started) / 1000).toFixed(1)}s`))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(closeDb);
