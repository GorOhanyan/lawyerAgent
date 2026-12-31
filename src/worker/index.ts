/**
 * Background worker (separate Node process): `pnpm worker`.
 * pg-boss on the same Postgres (no Redis). Runs ingest, parsing, card extraction, embeddings, reports.
 */
import "./load-env"; // first: some modules read their settings when they are imported
import { requireEnv } from "@/core/env";
import { startWorker } from "./bootstrap";

async function main() {
  requireEnv(["DATABASE_URL"]);
  const worker = await startWorker();
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal}: stopping worker`);
    await worker.stop();
    process.exit(0);
  };
  const onSignal = (signal: string) =>
    void shutdown(signal).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
