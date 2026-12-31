import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDb, databaseUrl, getDb } from "./index";
import { isPgliteUrl, migratePglite, pgliteDataDir } from "./pglite";

describe("DATABASE_URL=pglite://", () => {
  afterEach(async () => {
    await closeDb();
    vi.unstubAllEnvs();
  });

  it("recognises the scheme and extracts the data directory", () => {
    expect(isPgliteUrl("pglite://./data/pglite")).toBe(true);
    expect(isPgliteUrl("postgres://u:p@h/db")).toBe(false);
    expect(pgliteDataDir("pglite://./data/pglite")).toBe("./data/pglite");
    expect(pgliteDataDir("pglite:///srv/x")).toBe("/srv/x");
    expect(pgliteDataDir("pglite://memory")).toBeUndefined();
    expect(pgliteDataDir("pglite://")).toBeUndefined();
  });

  it("getDb() opens a persistent PGlite folder, migrations apply and data survives a reopen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pgl-"));
    try {
      vi.stubEnv("DATABASE_URL", `pglite://${dir}`);
      expect(databaseUrl()).toBe(`pglite://${dir}`);
      await migratePglite(getDb() as never, "drizzle");
      await getDb().execute(sql`insert into jurisdictions (code, name, language, fts_config, manifest) values ('xx', 'X', 'en', 'english', '{}')`);
      await closeDb();
      const rows = await getDb().execute(sql`select code from jurisdictions where code = 'xx'`);
      expect(rows.rows).toEqual([{ code: "xx" }]);
    } finally {
      await closeDb();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("separately loaded copies of the module share one connection, closeDb() resets it for all of them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pgl-"));
    // Next.js bundles routes and server actions separately: one process runs several copies of the module
    const load = async () => {
      vi.resetModules();
      return import("./index");
    };
    const [route, action] = [await load(), await load()];
    expect(route.getDb).not.toBe(action.getDb);
    const codes = async (copy: typeof route) => (await copy.getDb().execute(sql`select code from jurisdictions order by code`)).rows;
    const insert = (copy: typeof route, code: string) =>
      copy.getDb().execute(sql`insert into jurisdictions (code, name, language, fts_config, manifest) values (${code}, 'X', 'en', 'english', '{}')`);
    try {
      vi.stubEnv("DATABASE_URL", `pglite://${dir}`);
      const first = route.getDb();
      await migratePglite(first as never, "drizzle");
      expect(action.getDb() === first).toBe(true);
      await insert(route, "xx");
      await insert(action, "yy");
      expect(await codes(route)).toEqual([{ code: "xx" }, { code: "yy" }]);

      await action.closeDb();
      expect(route.getDb() === first).toBe(false);
      expect(await codes(route)).toEqual([{ code: "xx" }, { code: "yy" }]);
      expect(await codes(action)).toEqual([{ code: "xx" }, { code: "yy" }]);
    } finally {
      await route.closeDb();
      await action.closeDb();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("copies of the module share the Postgres pool as well", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://nobody@127.0.0.1:1/none"); // the pool connects on the first query only
    vi.resetModules();
    const route = await import("./index");
    vi.resetModules();
    const action = await import("./index");
    const first = route.getDb();
    try {
      expect(action.getDb() === first).toBe(true);
      await action.closeDb();
      expect(route.getDb() === first).toBe(false);
    } finally {
      await route.closeDb();
      await action.closeDb();
    }
  });
});
