/** The invented sample corpus and real data never end up in one database. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { count } from "drizzle-orm";
import { schema } from "@/core/db";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { syntheticActLines, toHtml } from "@/jurisdictions/ru/legislation/testing";
import { getRegistry } from "@/plugins/registry";
import { runIngestCli } from "../scripts/ingest";

const registry = getRegistry();
let db: AnyDb;
let close: () => Promise<void>;
let dir: string;
beforeEach(async () => {
  ({ db, close } = await createTestDb());
  dir = await mkdtemp(join(tmpdir(), "lawyerai-guard-"));
});
afterEach(async () => {
  await close();
  await rm(dir, { recursive: true, force: true });
});

const run = (...argv: string[]) => runIngestCli(argv, { db, registry, log: () => {} });
const rows = async () => ({
  decisions: (await db.select({ n: count() }).from(schema.decisions))[0]!.n,
  provisions: (await db.select({ n: count() }).from(schema.provisions))[0]!.n,
});

async function ownDecision() {
  await writeFile(join(dir, "a.txt"), "РЕШЕНИЕ\nДело N 2-1/2023\n10.01.2023\nСуд решил: иск удовлетворить.", "utf8");
  await writeFile(
    join(dir, "a.txt.meta.json"),
    JSON.stringify({ caseNumber: "2-1/2023", court: "Тестовый районный суд", instance: "first", decisionDate: "2023-01-10" }),
    "utf8",
  );
  return ["--j", "ru", "--d", "civil/land", "--dir", dir];
}
async function ownAct() {
  await writeFile(join(dir, "218-fz@2021-12-30.html"), toHtml(syntheticActLines({ editedAt: "30.12.2021", item2: "своя формулировка;" })));
  return ["--j", "ru", "--legislation", "--source", "consultant", "--dir", dir];
}

describe("sample corpus and real data stay apart", () => {
  it.each([
    ["decisions", ownDecision],
    ["laws", ownAct],
  ])("the sample is refused in a database with other %s", async (_name, own) => {
    await run(...(await own()));
    const before = await rows();
    await expect(run("--sample")).rejects.toThrow(/sample corpus.*empty database/s);
    expect(await rows()).toEqual(before);
  });

  it.each([
    ["decisions", ownDecision],
    ["laws", ownAct],
  ])("an import of %s is refused in a database with the sample corpus", async (_name, own) => {
    await run("--sample");
    const before = await rows();
    await expect(run(...(await own()))).rejects.toThrow(/sample corpus.*new empty database/s);
    expect(await rows()).toEqual(before);
  });

  it("every invented decision says so in the name of its court, and courts are still recognised", async () => {
    await run("--sample");
    const decisions = await db.select().from(schema.decisions);
    expect(decisions.filter((d) => !d.court.endsWith(" (учебный пример)"))).toEqual([]);
    expect(decisions.filter((d) => !d.courtCode)).toEqual([]);
  });
});
