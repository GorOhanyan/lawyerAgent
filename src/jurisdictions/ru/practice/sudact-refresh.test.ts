import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { upsertDecision, type AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { getRegistry } from "@/plugins/registry";
import { refreshSudact } from "./sudact-refresh";

const TEXT = [
  "Мотивированное решение составлено 29 апреля 2026 года",
  "РЕШЕНИЕ",
  "15 апреля 2026 года",
  "Новомосковский городской суд Тульской области в составе судьи,",
  "рассмотрев гражданское дело по иску о взыскании долга",
].join("\n");

/** A row as an earlier parser stored it: the day the text was written out and the wrong level of the court. */
const stored = {
  jurisdiction: "ru",
  domain: "civil/contracts",
  externalId: "AAA",
  court: "Новомосковский городской суд",
  courtCode: "appeal_general",
  instance: "appeal" as const,
  docType: "решение",
  decisionDate: "2026-04-29",
  caseNumber: "2-1/2026",
  text: TEXT,
  metadata: {
    vendor: "sudact",
    title: "Решение № 2-1/2026 от 30 апреля 2026 г. по делу № 2-1/2026",
    sudactDate: "2026-04-30",
    sudactWarnings: ["decision date from the text (2026-04-29) differs from sudact (2026-04-30)", "court not linked"],
  },
};

describe("refreshSudact", () => {
  let db: AnyDb;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    await syncPlugins(db as never, getRegistry());
    await upsertDecision(stored, { db });
  });
  afterAll(() => close());

  const row = async () => (await db.select().from(schema.decisions).where(eq(schema.decisions.externalId, "AAA")))[0]!;

  it("reports without writing on a dry run", async () => {
    expect(await refreshSudact({ dry: true }, { db })).toEqual({ checked: 1, changed: 1, decisionDate: 1, courtCode: 1, instance: 1 });
    expect(await row()).toMatchObject({ decisionDate: "2026-04-29", courtCode: "appeal_general" });
  });

  it("rewrites date, court level and instance from the stored text and title, once", async () => {
    await refreshSudact({}, { db });
    const r = await row();
    expect(r).toMatchObject({ decisionDate: "2026-04-15", courtCode: "district", instance: "first", text: TEXT });
    expect(r.metadata).toMatchObject({
      sudactDate: "2026-04-30",
      sudactWarnings: ["court not linked", "decision date from the text (2026-04-15) differs from sudact (2026-04-30)"],
    });
    expect((await refreshSudact({}, { db })).changed).toBe(0);
  });
});
