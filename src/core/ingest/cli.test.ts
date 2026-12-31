/** `pnpm ingest`: a failed import must not look like a successful one, and network sources are never implicit. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { createRegistry, getRegistry, type PracticeSource, type PluginRegistry } from "@/plugins/registry";
import { generatedDomains } from "@/plugins/generated";
import { countImportErrors, runIngestCli } from "../../../scripts/ingest";
import { ingestPractice } from "./practice";
import type { AnyDb } from "./practice/store";
import { createTestDb } from "./practice/testing";

const D = "civil/land";
const registry = getRegistry();
let db: AnyDb;
let close: () => Promise<void>;
let dir: string;
const run = (argv: string[]) => runIngestCli(argv, { db, registry, log: () => {} });

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  dir = await mkdtemp(join(tmpdir(), "ingest-cli-"));
  await writeFile(join(dir, "good.txt"), "Решение Люберецкого городского суда от 10.01.2023 N 2-777/2022\nСуд решил: иск удовлетворить.");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await close();
});

/** The registry with one more practice source that yields two decisions and then loses the connection. */
function withBrokenListing(): PluginRegistry {
  const doc = (externalId: string, instance: "first" | "appeal", decisionDate: string) => ({
    externalId, instance, decisionDate, court: `Арбитражный суд ${instance}`, caseNumber: "А40-5/2023", text: `Текст ${externalId}`,
  });
  const docs = [doc("a", "first", "2023-01-10"), doc("b", "appeal", "2023-05-10")];
  const source: PracticeSource = {
    id: "broken",
    name: "broken listing",
    async *list() {
      yield* docs.map((d) => ({ externalId: d.externalId }));
      throw new Error("connection lost");
    },
    fetch: async (ref) => docs.find((d) => d.externalId === ref.externalId)!,
  };
  const ru = registry.jurisdiction("ru");
  return createRegistry([{ code: "ru", plugin: { ...ru, practice: [source] } }], generatedDomains);
}

describe("pnpm ingest", () => {
  it("--legislation needs an explicit --source and names the available ones", async () => {
    await expect(run(["--j", "ru", "--legislation"])).rejects.toThrow(/--source.*pravo-actual/);
  });

  it("counts failed documents of every step; a clean import has none", async () => {
    const argv = ["--j", "ru", "--d", D, "--source", "files", "--dir", dir];
    expect(countImportErrors(await run(argv))).toBe(0);
    await writeFile(join(dir, "bad.txt"), "Документ без номера и даты");
    const out = await run(argv);
    expect(out.ingest).toMatchObject({ duplicates: 1, errors: [{ error: expect.stringContaining("case number") }] });
    expect(countImportErrors(out)).toBe(1);
    expect(countImportErrors(await run(["--j", "ru", "--legislation", "--source", "files", "--dir", join(dir, "missing")]))).toBe(1);
    expect(countImportErrors({ practice: { a: { errors: [1] }, b: { errors: [] } }, legislation: { errors: [2, 3] } })).toBe(3);
  });

  it("a run in which everything failed does not mark the source as synced", async () => {
    const synced = async () => (await db.select().from(schema.sources).where(eq(schema.sources.code, "consultant")))[0]?.lastSyncedAt;
    const badDir = await mkdtemp(join(tmpdir(), "ingest-cli-bad-"));
    await writeFile(join(badDir, "bad.txt"), "Документ без номера и даты");
    await run(["--j", "ru", "--d", D, "--source", "consultant", "--dir", badDir]);
    await rm(badDir, { recursive: true, force: true });
    expect(await synced()).toBeNull();
    await run(["--j", "ru", "--d", D, "--source", "consultant", "--dir", dir]);
    expect(await synced()).toBeInstanceOf(Date);
  });

  it("a listing that breaks off fails loudly, but what was stored is linked", async () => {
    await expect(ingestPractice({ jurisdiction: "ru", domain: D, sourceId: "broken" }, { db, registry: withBrokenListing() })).rejects.toThrow("connection lost");
    const rows = await db.select().from(schema.decisions).where(eq(schema.decisions.caseNumber, "А40-5/2023"));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.caseGroupId)).size).toBe(1);
  });
});
