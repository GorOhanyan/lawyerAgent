import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisions } from "@/core/db/schema";
import { ingestLegislation, resolveProvision } from "@/core/ingest/legislation";
import { createTestDb, testRegistry } from "@/core/ingest/legislation/testing";
import { plugin } from "../index";
import { createPravoGovSource, pravoGovConfigFromEnv } from "./pravo-gov";
import { syntheticActLines, toDocx, toHtml, toRtf } from "./testing";

describe("ru file import end-to-end (PGlite)", () => {
  let dir: string;
  let ctx: Awaited<ReturnType<typeof createTestDb>>;
  const registry = testRegistry("ru", plugin);
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "t1-ru-"));
    ctx = await createTestDb("ru", { name: "РФ", language: "ru", ftsConfig: "russian" });
    // Two editions of the same act in different formats; only art. 26 part 1 item 2 differs.
    await writeFile(join(dir, "218-fz@2019-12-30.rtf"), toRtf(syntheticActLines({ editedAt: "30.12.2019", item2: "старая формулировка;", chrome: true })), "latin1");
    await writeFile(join(dir, "218-fz@2021-12-30.docx"), toDocx(syntheticActLines({ editedAt: "30.12.2021", item2: "новая формулировка;" })));
  });
  afterAll(async () => {
    await ctx.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("imports both editions as revisions", async () => {
    const stats = await ingestLegislation({ jurisdiction: "ru", sourceId: "consultant", dir }, { db: ctx.db, registry });
    expect(stats.errors).toEqual([]);
    expect(stats.acts).toBe(1);
    expect(stats.revisions).toBe(7 + 3); // 7 provisions in edition 1 + changed item, its part and article
  });

  it("only the changed chain got a new revision (item, its part, its article)", async () => {
    const all = await ctx.db.select().from(provisions);
    const multi = all.filter((p) => all.filter((q) => q.path === p.path).length > 1).map((p) => p.path);
    expect([...new Set(multi)].sort()).toEqual(["art:26", "art:26/part:1", "art:26/part:1/item:2"]);
  });

  it("resolveProvision picks the 2019 vs 2021 wording", async () => {
    const args = { jurisdiction: "ru", actId: "218-ФЗ@2015-07-13", path: "art:26/part:1/item:2" };
    const old = await resolveProvision({ ...args, date: "2020-06-01" }, { db: ctx.db });
    const cur = await resolveProvision({ ...args, date: "2022-06-01" }, { db: ctx.db });
    expect(old?.changedSince).toBe(true);
    expect(cur?.changedSince).toBe(false);
    const [o] = await ctx.db.select().from(provisions).where(eq(provisions.id, old!.provisionId));
    expect(o?.text).toBe("старая формулировка;");
    expect(await resolveProvision({ ...args, date: "2019-01-01" }, { db: ctx.db })).toBeNull();
  });

  it("re-import is a no-op; a broken file is reported, not fatal", async () => {
    await writeFile(join(dir, "broken.html"), toHtml(["Просто текст без даты", "Статья 1. А", "Т."]));
    const stats = await ingestLegislation({ jurisdiction: "ru", sourceId: "garant", dir }, { db: ctx.db, registry });
    expect(stats).toMatchObject({ acts: 1, revisions: 0 });
    expect(stats.errors).toHaveLength(1);
    expect(stats.errors[0]?.error).toMatch(/broken\.html.*edition date/);
  });

  it("requires --dir", async () => {
    const stats = await ingestLegislation({ jurisdiction: "ru", sourceId: "files" }, { db: ctx.db, registry });
    expect(stats.errors[0]?.error).toMatch(/--dir/);
  });
});

describe("pravo-gov adapter (mocked HTTP)", () => {
  const calls: string[] = [];
  const html = toHtml(["Федеральный закон от 13.07.2015 N 218-ФЗ «О тестовой регистрации»", "Статья 1. Предмет", "1. Текст первой части."]);
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
  const fetchMock = async (url: string) => {
    calls.push(url);
    if (url.includes("/api/Documents")) {
      return json({ pagesTotalCount: 1, items: [{ eoNumber: "0001201507130001", complexName: "Федеральный закон", number: "218-ФЗ", documentDate: "2015-07-13T00:00:00" }] });
    }
    const buf = Buffer.from(html);
    return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer };
  };
  const config = pravoGovConfigFromEnv({ PRAVO_GOV_BASE_URL: "http://pravo.test/", PRAVO_GOV_MIN_INTERVAL_MS: "0" });

  it("reads config from env", () => {
    expect(config).toMatchObject({ baseUrl: "http://pravo.test", minIntervalMs: 0, pageSize: 30 });
  });

  it("lists acts and yields the first-publication text as revisions", async () => {
    const src = createPravoGovSource(config, fetchMock);
    const acts = [];
    for await (const a of src.fetchActs({ limit: 5 })) acts.push(a);
    expect(acts).toMatchObject([{ externalId: "218-ФЗ@2015-07-13", adoptedAt: "2015-07-13", metadata: { eoNumber: "0001201507130001" } }]);
    const revs = [];
    for await (const r of src.fetchRevisions(acts[0]!)) revs.push(r);
    expect(revs.map((r) => [r.path, r.validFrom])).toEqual([["art:1", "2015-07-13"], ["art:1/part:1", "2015-07-13"]]);
    expect(calls[0]).toMatch(/^http:\/\/pravo\.test\/api\/Documents\?Index=1&PageSize=30/);
    expect(calls[1]).toBe("http://pravo.test/Document/Text/0001201507130001");
  });

  it("retries 5xx and fails fast on 4xx", async () => {
    let n = 0;
    const flaky = async () => (++n < 2 ? { ok: false, status: 503, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) } : json({ items: [] }));
    const src = createPravoGovSource({ ...config, maxRetries: 2 }, flaky);
    for await (const _ of src.fetchActs()) void _;
    expect(n).toBe(2);
    const notFound = createPravoGovSource({ ...config, maxRetries: 2 }, async () => ({ ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }));
    await expect((async () => { for await (const _ of notFound.fetchActs()) void _; })()).rejects.toThrow(/404/);
  });
});
