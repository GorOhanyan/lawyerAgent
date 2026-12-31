import { PgBoss } from "pg-boss";
import { databaseUrl } from "@/core/db";
import { enqueue, queueOptions } from "@/worker/jobs";
import { ReportBusyError, answerOnce } from "@/worker/tasks";

let bossPromise: Promise<PgBoss> | undefined;

async function reportBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss(databaseUrl());
      await boss.start();
      await boss.createQueue("report.answer", queueOptions["report.answer"]);
      return boss;
    })().catch((error) => {
      bossPromise = undefined;
      throw error;
    });
  }
  return bossPromise;
}

/** Embedded database: reports are built in this process and nothing retries them after a restart. */
export const isLocalQueue = (): boolean => databaseUrl().startsWith("pglite://");

// Queries scheduled or running here. On globalThis, because every route is a separate bundle of one process.
const KEY = Symbol.for("lawyerai.localReports");
const store = globalThis as unknown as Record<symbol, Set<string> | undefined>;

async function runLocally(queryId: string): Promise<void> {
  try {
    await answerOnce(queryId);
  } catch (error) {
    // Busy: an MCP call is building the same report, nothing is wrong.
    if (!(error instanceof ReportBusyError)) console.error("local report.answer failed", error);
  }
}

export async function enqueueReportAnswer(queryId: string): Promise<string | null> {
  if (isLocalQueue()) {
    const running = (store[KEY] ??= new Set());
    if (running.has(queryId)) return null;
    running.add(queryId);
    setImmediate(() => void runLocally(queryId).finally(() => running.delete(queryId)));
    return null;
  }
  return enqueue(await reportBoss(), "report.answer", { queryId });
}
