/**
 * Brings up the local PGlite server (`pnpm db:serve`) when DATABASE_URL points at 127.0.0.1/localhost:5433 and nothing
 * listens there. Does nothing for a live port or any other DATABASE_URL. A lock file guards against two servers
 * opening data/pglite at once.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface Target {
  host: string;
  port: number;
}

export function localTarget(url: string | undefined): Target | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (!/^postgres(ql)?:$/.test(u.protocol)) return null;
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return null;
    if (Number(u.port) !== 5433) return null;
    return { host: u.hostname, port: 5433 };
  } catch {
    return null;
  }
}

export function portOpen(t: Target, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: t.host, port: t.port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** Arguments of the `db:serve` script from package.json. */
export function serveArgs(pkgPath = path.resolve("package.json")): string[] {
  const cmd: string = JSON.parse(readFileSync(pkgPath, "utf8")).scripts["db:serve"];
  const m = /^pglite-server\s+(.*)$/.exec(cmd);
  if (!m) throw new Error("db:serve is not a plain pglite-server command");
  return m[1]!.split(/\s+/);
}

export interface Deps {
  isOpen: (t: Target) => Promise<boolean>;
  spawnServer: (args: string[], logFile: string) => void;
  lockFile: string;
  logFile: string;
  waitMs: number;
  sleep: (ms: number) => Promise<void>;
  args: () => string[];
}

const defaults = (t: Target): Deps => ({
  isOpen: portOpen,
  spawnServer(args, logFile) {
    const out = openSync(logFile, "a");
    const child = spawn(path.resolve("node_modules/.bin/pglite-server"), args, { detached: true, stdio: ["ignore", out, out] });
    child.unref();
    closeSync(out);
  },
  lockFile: path.join(os.tmpdir(), `lawyerai-pglite-${t.port}.lock`),
  logFile: path.join(os.tmpdir(), `lawyerai-pglite-${t.port}.log`),
  waitMs: 60_000,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  args: () => serveArgs(),
});

function lockHolderAlive(file: string): boolean {
  try {
    const pid = Number(readFileSync(file, "utf8"));
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitOpen(t: Target, d: Deps): Promise<boolean> {
  for (let waited = 0; waited < d.waitMs; waited += 500) {
    if (await d.isOpen(t)) return true;
    await d.sleep(500);
  }
  return d.isOpen(t);
}

/** Returns "skipped" | "running" | "started" | "failed". */
export async function ensureDb(url: string | undefined, over: Partial<Deps> = {}): Promise<"skipped" | "running" | "started" | "failed"> {
  const t = localTarget(url);
  if (!t) return "skipped";
  const d = { ...defaults(t), ...over };
  if (await d.isOpen(t)) return "running";

  // Another starter may be mid-launch: if its lock is held by a live process, just wait for the port.
  if (existsSync(d.lockFile) && lockHolderAlive(d.lockFile)) return (await waitOpen(t, d)) ? "running" : "failed";
  try {
    unlinkSync(d.lockFile);
  } catch {
    /* none */
  }
  try {
    writeFileSync(d.lockFile, String(process.pid), { flag: "wx" });
  } catch {
    return (await waitOpen(t, d)) ? "running" : "failed";
  }
  try {
    if (await d.isOpen(t)) return "running"; // re-check under the lock
    d.spawnServer(d.args(), d.logFile);
    return (await waitOpen(t, d)) ? "started" : "failed";
  } finally {
    try {
      unlinkSync(d.lockFile);
    } catch {
      /* gone */
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    try {
      process.loadEnvFile?.(".env");
    } catch {
      /* no .env */
    }
    const r = await ensureDb(process.env.DATABASE_URL);
    if (r === "started") console.log("ensure-db: pglite-server started");
    if (r === "failed") console.error("ensure-db: database did not come up (see log in tmpdir); continuing");
  })().then(() => process.exit(0));
}
