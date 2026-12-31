import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { schema } from "@/core/db";
import { EMBEDDING_DIM } from "@/core/db/columns";
import { syncPlugins } from "@/core/db/sync-plugins";
import { upsertDecision } from "@/core/ingest/practice";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { embedChunks } from "@/core/retrieval";
import type { Embedder, RetrievalDb } from "@/core/retrieval/types";
import { getRegistry } from "@/plugins/registry";
import { gatherEvidence } from "./context";

/** Texts about boundaries point one way, all others the opposite way; counts the calls. */
class CountingEmbedder implements Embedder {
  readonly model = "counting";
  readonly dim = EMBEDDING_DIM;
  queries = 0;
  async embed(texts: string[], kind: "query" | "document") {
    if (kind === "query") this.queries++;
    return texts.map((t) => {
      const v = new Array<number>(EMBEDDING_DIM).fill(0);
      v[/границ/i.test(t) ? 0 : 1] = 1;
      return v;
    });
  }
}

const QUERY = "граница земельного участка межевание";

describe("gatherEvidence", () => {
  let db: AnyDb;
  let close: () => Promise<void>;
  const ids: Record<string, string> = {};
  const gather = (embedder: Embedder) =>
    gatherEvidence(QUERY, "ru", "civil/land", [], { db: db as unknown as RetrievalDb, embedder, proceedings: null });

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    await syncPlugins(db as never, getRegistry());
    const add = async (key: string, caseNumber: string, text: string) => {
      const r = await upsertDecision(
        { externalId: caseNumber, caseNumber, text, court: "Районный суд", instance: "first", decisionDate: "2023-03-01", jurisdiction: "ru", domain: "civil/land" } as never,
        { db, registry: getRegistry() },
      );
      ids[key] = r.id;
    };
    await add("survey", "2-1/2023", "Межевание проведено, граница земельного участка истца установлена.");
    await add("rent", "2-2/2023", "Взыскана плата за аренду участка.");
    await embedChunks({}, { db: db as unknown as RetrievalDb, embedder: new CountingEmbedder() });
    const [act] = await db.insert(schema.acts).values({ jurisdiction: "ru", externalId: "t", kind: "code", title: "Кодекс", shortTitle: "К" }).returning();
    await db.insert(schema.provisions).values({ actId: act!.id, jurisdiction: "ru", path: "art:1", label: "ст. 1", text: "Граница участка.", validFrom: "2020-01-01", contentHash: "p1", ftsConfig: "russian" });
  });
  afterAll(() => close());

  it("embeds the question once for decisions and legislation together", async () => {
    const embedder = new CountingEmbedder();
    const ev = await gather(embedder);
    expect(embedder.queries).toBe(1);
    expect(ev.wordsOnly).toBe(false);
    expect([...ev.decisionTexts.keys()]).toEqual([ids.survey]);
    expect(ev.norms.map((n) => n.label)).toEqual(["ст. 1"]);
  });

  it("finds decisions by words when the embedder is down", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const down: Embedder = { model: "down", dim: EMBEDDING_DIM, embed: () => Promise.reject(new Error("HTTP 503")) };
    const ev = await gather(down);
    expect(ev.wordsOnly).toBe(true);
    expect([...ev.decisionTexts.keys()]).toEqual([ids.survey]);
    expect(ev.norms).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
