/** Worker startup, separated from process wiring (index.ts) so it can be tested with a fake pg-boss. */
import { PgBoss } from "pg-boss";
import { closeDb, databaseUrl, getDb, type Db } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { getRegistry, type PluginRegistry } from "@/plugins/registry";
import { registerJobs, type BossRegistrar, type JobName } from "./jobs";
import { releaseReportLeases } from "./tasks";

/** Shorter than the 10 s a container gets between SIGTERM and SIGKILL, so that the leases are released in time. */
const STOP_TIMEOUT_MS = 8000;

/** The subset of PgBoss the worker uses. */
export interface WorkerBoss extends BossRegistrar {
  on(event: "error", listener: (err: Error) => void): unknown;
  start(): Promise<unknown>;
  stop(opts?: { graceful?: boolean; timeout?: number }): Promise<unknown>;
}

export interface WorkerDeps {
  registry?: PluginRegistry;
  db?: Db;
  createBoss?: () => WorkerBoss;
  register?: (boss: WorkerBoss) => Promise<JobName[]>;
  close?: () => Promise<void>;
  log?: (msg: string) => void;
  logError?: (msg: string, err: unknown) => void;
}

export interface RunningWorker {
  boss: WorkerBoss;
  jobNames: JobName[];
  /** Graceful stop: give active jobs time to finish, release the drafts of the rest, close the DB pool. */
  stop(): Promise<void>;
}

function createPgBoss(): WorkerBoss {
  const url = databaseUrl();
  if (url.startsWith("pglite://")) {
    throw new Error("The worker needs a Postgres connection: run `pnpm db:serve` and point DATABASE_URL at it (see .env.example)");
  }
  return new PgBoss(url) as unknown as WorkerBoss;
}

/** Syncs plugins into the DB, starts pg-boss, creates the queues and subscribes the handlers. */
export async function startWorker(deps: WorkerDeps = {}): Promise<RunningWorker> {
  const registry = deps.registry ?? getRegistry();
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  const boss = deps.createBoss?.() ?? createPgBoss();
  await syncPlugins(deps.db ?? getDb(), registry);
  log(
    `plugins: jurisdictions=[${registry.listJurisdictions().map((j) => j.manifest.code)}] ` +
      `domains=[${registry.listDomains().map((d) => d.slug)}]`,
  );

  boss.on("error", (err) => logError("pg-boss error:", err));
  await boss.start();

  const jobNames = await (deps.register ?? ((b) => registerJobs(b)))(boss);
  log(`worker started: ${jobNames.join(", ")}`);

  return {
    boss,
    jobNames,
    stop: async () => {
      await boss.stop({ graceful: true, timeout: STOP_TIMEOUT_MS });
      // pg-boss has already failed (and will retry) the jobs that did not finish in time
      await releaseReportLeases();
      await (deps.close ?? closeDb)();
    },
  };
}
