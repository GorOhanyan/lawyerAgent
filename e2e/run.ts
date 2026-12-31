/**
 * The e2e suite without real model calls: a fake OpenRouter (fake-openrouter.ts) and the synthetic corpus.
 *
 *   pnpm build
 *   E2E_DATABASE_URL=postgres://… pnpm exec tsx e2e/run.ts [Playwright arguments]
 *
 * E2E_DATABASE_URL  an empty throwaway Postgres with pgvector: it is migrated and filled here
 * E2E_PORT          first port to try (5310); ports up to 5330 are used
 * E2E_SHOTS         folder for screenshots
 * PW_CHROMIUM       browser executable; by default the newest one in ~/.cache/ms-playwright
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { createFakeOpenRouter, type Calls } from "./fake-openrouter";

const LAST_PORT = 5330;
const SAMPLE_DECISIONS = 50;
const READY_TIMEOUT_MS = 60_000;
const PASSWORD = "e2e-password";
const TSX = "node_modules/tsx/dist/cli.mjs";

/** Settings of the site that differ between the runs of the suite; the names are the Playwright projects. */
const SITES: Record<string, Record<string, string>> = {
  open: {},
  limits: { RATE_LIMIT_PER_MINUTE: "1" },
  password: { APP_PASSWORD: PASSWORD },
};

function databaseUrl(): string {
  const url = process.env.E2E_DATABASE_URL?.trim();
  if (!url) throw new Error("E2E_DATABASE_URL is not set: give an empty throwaway Postgres database");
  const { protocol, port } = new URL(url);
  if (!/^postgres(ql)?:$/.test(protocol)) throw new Error("E2E_DATABASE_URL must be a postgres:// address");
  if (port === "5433") throw new Error("E2E_DATABASE_URL points at port 5433, the development database: use a throwaway one");
  return url;
}

/** The suite writes to the database, so one with more than the sample corpus is refused. */
async function assertThrowaway(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query("select to_regclass('public.decisions') is not null as migrated");
    if (!rows[0].migrated) return;
    const count = (await client.query("select count(*)::int as n from decisions")).rows[0].n as number;
    if (count > SAMPLE_DECISIONS) throw new Error(`E2E_DATABASE_URL holds ${count} decisions, so it is not a throwaway database`);
  } finally {
    await client.end();
  }
}

/** Newest browser already on the disk, the headless shell first: it needs fewer system libraries. undefined = let Playwright look for its own revision. */
function installedChromium(): string | undefined {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache/ms-playwright");
  if (!existsSync(root)) return undefined;
  const revision = (dir: string) => Number(dir.split("-").at(-1));
  return readdirSync(root)
    .filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d))
    .sort((a, b) => revision(b) - revision(a) || Number(b.includes("headless")) - Number(a.includes("headless")))
    .flatMap((d) => [join(root, d, "chrome-headless-shell-linux64/chrome-headless-shell"), join(root, d, "chrome-linux64/chrome")])
    .find((file) => existsSync(file));
}

/** Whether nothing listens there yet. */
const isFree = (port: number) =>
  new Promise<boolean>((done) => {
    const probe = net.createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });

async function freePort(): Promise<number> {
  const first = Number(process.env.E2E_PORT || 5310);
  for (let port = first; port <= LAST_PORT; port++) {
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port in ${first}-${LAST_PORT}`);
}

/**
 * All variables of the site and the scripts. Nothing is inherited except what a process needs to start, and every
 * setting of the app is named, blank if unused: a variable that is set, even to "", wins over the settings file.
 */
function appVariables(url: string, provider: string): NodeJS.ProcessEnv {
  const system = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "TZ"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
  return {
    ...system,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    DATABASE_URL: url,
    DB_POOL_MAX: "10",
    APP_URL: "http://127.0.0.1",
    APP_PASSWORD: "",
    REVIEW_WITHOUT_PASSWORD: "",
    TRUSTED_IP_HEADER: "",
    // 0 = no limit
    RATE_LIMIT_PER_MINUTE: "0",
    RATE_LIMIT_PER_DAY: "0",
    RATE_LIMIT_REPORTS_PER_DAY: "0",
    MAX_CONCURRENT_ANSWERS: "4",
    OPENROUTER_API_KEY: "e2e-dummy-key",
    OPENROUTER_BASE_URL: provider,
    DECISIONS_API: "",
    LLM_SYNTH_MODEL: "fake/synth",
    LLM_CHAT_MODEL: "fake/chat",
    LLM_EXTRACT_MODEL: "fake/extract",
    LLM_CRITIC_MODEL: "fake/critic",
    LLM_DECISION_MODEL: "fake/decision",
    LLM_COUNCIL_MODELS: "fake/council",
    LLM_CHAT_REASONING: "off",
    LLM_MAX_ATTEMPTS: "2",
    LLM_TIMEOUT_MS: "30000",
    LLM_LOG: "",
    OPINION_ENABLED: "false",
    EMBEDDINGS_PROVIDER: "openrouter",
    EMBEDDINGS_MODEL: "fake/embedding",
    EMBEDDINGS_API_KEY: "e2e-dummy-key",
    EMBEDDINGS_BASE_URL: provider,
    EMBEDDINGS_TIMEOUT_MS: "",
    EMBEDDING_DIM: "1024",
    CHAT_MAX_VECTOR_DIST: "0.5",
    LEGISLATION_MAX_VECTOR_DIST: "",
    RERANK_PROVIDER: "",
    RERANK_MODEL: "",
    RERANK_API_KEY: "",
    RERANK_BASE_URL: "",
  };
}

const running = new Set<ChildProcess>();

/** Own process group, so that the children of the child are stopped with it. */
function start(args: string[], variables: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, args, { env: variables, stdio: ["ignore", "inherit", "inherit"], detached: true });
  running.add(child);
  child.once("exit", () => running.delete(child));
  return child;
}

function kill(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    /* already gone */
  }
}

const exited = (child: ChildProcess) =>
  new Promise<number>((done, fail) => {
    child.once("error", fail);
    if (child.exitCode !== null || child.signalCode !== null) done(child.exitCode ?? 1);
    else child.once("exit", (code) => done(code ?? 1));
  });

async function stop(child: ChildProcess): Promise<void> {
  const gone = exited(child);
  kill(child, "SIGTERM");
  const force = setTimeout(() => kill(child, "SIGKILL"), 5_000);
  await gone;
  clearTimeout(force);
}

async function step(name: string, args: string[], variables: NodeJS.ProcessEnv): Promise<void> {
  console.log(`e2e: ${name}`);
  const code = await exited(start(args, variables));
  if (code !== 0) throw new Error(`${name} failed with code ${code}`);
}

async function waitReady(site: ChildProcess, base: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (site.exitCode !== null || site.signalCode !== null) throw new Error("next start ended before it was ready");
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5_000) })
      .then((r) => r.json() as Promise<{ db?: string }>)
      .catch(() => null);
    if (health?.db === "ok") return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the site at ${base} is not ready`);
}

async function main(): Promise<number> {
  const url = databaseUrl();
  if (!existsSync(".next/BUILD_ID")) throw new Error("there is no production build: run `pnpm build` first");
  await assertThrowaway(url);
  const shots = process.env.E2E_SHOTS ? resolve(process.env.E2E_SHOTS) : "";
  if (shots) mkdirSync(shots, { recursive: true });

  const fake = createFakeOpenRouter();
  await new Promise<void>((ready, fail) => fake.once("error", fail).listen(0, "127.0.0.1", ready));
  const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  const variables = appVariables(url, `${fakeUrl}/api/v1`);
  try {
    await step("migrations", [TSX, "src/core/db/migrate.ts"], variables);
    await step("sample corpus", [TSX, "scripts/ingest.ts", "--sample"], variables);
    await step("vectors and review queue", [TSX, "e2e/seed.ts"], variables);

    let failed = 0;
    for (const [project, settings] of Object.entries(SITES)) {
      const port = await freePort();
      const base = `http://127.0.0.1:${port}`;
      console.log(`e2e: ${project} at ${base}`);
      const site = start(["node_modules/next/dist/bin/next", "start", "-p", String(port), "-H", "127.0.0.1"], { ...variables, APP_URL: base, ...settings });
      try {
        await waitReady(site, base);
        const code = await exited(
          start(["node_modules/@playwright/test/cli.js", "test", `--project=${project}`, `--output=test-results/${project}`, ...process.argv.slice(2)], {
            ...process.env,
            E2E_BASE_URL: base,
            E2E_FAKE_URL: fakeUrl,
            E2E_PASSWORD: PASSWORD,
            E2E_SHOTS: shots,
            PW_CHROMIUM: process.env.PW_CHROMIUM || installedChromium(),
          }),
        );
        failed ||= code;
      } finally {
        await stop(site);
      }
    }

    const calls = (await (await fetch(`${fakeUrl}/__calls`)).json()) as Calls;
    console.log(`e2e: fake provider calls: ${JSON.stringify(calls)}`);
    if (calls.unexpected.length > 0) throw new Error("the app sent requests the fake provider does not know, see above");
    return failed;
  } finally {
    fake.close();
    fake.closeAllConnections();
  }
}

process.once("exit", () => running.forEach((child) => kill(child, "SIGKILL")));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => process.exit(1));

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error("e2e:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
