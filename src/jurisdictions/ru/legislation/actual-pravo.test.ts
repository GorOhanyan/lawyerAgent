import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { provisions } from "@/core/db/schema";
import { ingestLegislation, planRevisions, resolveProvision } from "@/core/ingest/legislation";
import { createTestDb, testRegistry } from "@/core/ingest/legislation/testing";
import { plugin } from "../index";
import { actualConfigFromEnv, createActualClient, type ActualClient, type ActualRedaction, type FetchLike } from "./actual-api";
import type { CatalogAct } from "./actual-catalog";
import { createActualPravoSource, dedupeByDate, foldEditions, textGaps, type TimelineEdition } from "./actual-pravo";
import { articleRevisions } from "./parse-act";
import { pravoHtmlToLines } from "./pravo-html";

const fixture = (name: string) => readFile(join(__dirname, "__fixtures__", name), "utf8");

describe("pravoHtmlToLines + articleRevisions on live excerpts", () => {
  it("ГК РФ: articles with parts, superscript numbers, repealed articles, notes dropped", async () => {
    const revs = articleRevisions(pravoHtmlToLines(await fixture("gk1-excerpt.html")), "2026-10-23", "t");
    const byPath = new Map(revs.map((r) => [r.path, r]));
    // art. 317.1 is "317<sup>1</sup>" in the portal's markup
    expect(byPath.get("art:317.1")).toMatchObject({ label: "ст. 317.1", heading: "Проценты по денежному обязательству" });
    expect(byPath.get("art:317.1/part:1")?.text).toMatch(/^1\. В случаях, когда законом или договором предусмотрено/);
    expect(byPath.get("art:317/part:1")?.text).toContain("(статья 140)");
    // 333: three parts; the "(Статья в редакции ...)" and "(О несоответствии Конституции ...)" notes are not law text
    expect([...byPath.keys()].filter((p) => p.startsWith("art:333"))).toEqual(["art:333", "art:333/part:1", "art:333/part:2", "art:333/part:3"]);
    expect(byPath.get("art:333/part:1")).toMatchObject({ label: "ч. 1 ст. 333" });
    expect(byPath.get("art:333/part:1")?.text).toMatch(/^1\. Если подлежащая уплате неустойка явно несоразмерна/);
    expect(byPath.get("art:333/part:3")?.text).not.toMatch(/в редакции|Конституции/i);
    expect(byPath.get("art:333")?.heading).toBe("Уменьшение неустойки");
    // repealed: heading-only article + "(Статья утратила силу ...)" in class H (91) or in a plain paragraph (123.13)
    expect(byPath.get("art:91")).toMatchObject({ text: "Утратила силу." });
    expect(byPath.get("art:123.13")).toMatchObject({ text: "Утратила силу." });
    // "1. Общие положения о залоге" is a sub-heading, not part 1 of the previous article
    expect(byPath.get("art:333/part:4")).toBeUndefined();
    expect(byPath.get("art:334/part:1")?.text).toMatch(/^1\. В силу залога/);
    // unnumbered paragraph of a part stays inside the part
    expect(byPath.get("art:334/part:1")?.text).toContain("В случаях и в порядке, которые предусмотрены законом");
  });

  it("ТК РФ ст. 81: items, sub-items inside the item, repealed item", async () => {
    const revs = articleRevisions(pravoHtmlToLines(await fixture("tk-excerpt.html")), "2026-10-23", "t");
    const byPath = new Map(revs.map((r) => [r.path, r]));
    expect(byPath.get("art:81")?.heading).toBe("Расторжение трудового договора по инициативе работодателя");
    expect(byPath.get("art:81/item:2")).toMatchObject({ label: "п. 2 ст. 81", text: "сокращения численности или штата работников организации, индивидуального предпринимателя;" });
    expect(byPath.get("art:81/item:7.1")?.label).toBe("п. 7.1 ст. 81");
    expect(byPath.get("art:81/item:6")?.text).toMatch(/^однократного грубого нарушения[^]*\nа\) прогула/);
    expect(byPath.get("art:81/item:12")?.text).toBe("Утратил силу.");
    expect(byPath.get("art:81/item:11")?.text).not.toMatch(/12\)/);
  });
});

describe("editions -> revisions", () => {
  const ed = (date: string, rows: Array<[string, string]> | null): TimelineEdition => ({
    date,
    ref: `ed ${date}`,
    rows: rows && rows.map(([path, text]) => ({ path, label: path, text })),
  });

  it("merges unchanged text over consecutive editions, closes at the next edition, leaves gaps open-ended nowhere", () => {
    const revs = foldEditions([
      ed("2022-03-01", [["art:1", "A"], ["art:2", "B"]]),
      ed("2023-01-01", [["art:1", "A"], ["art:2", "B2"]]),
      ed("2024-01-01", [["art:1", "A"]]), // art:2 vanished
    ]);
    const of = (p: string) => revs.filter((r) => r.path === p).map((r) => [r.validFrom, r.validTo, r.text]);
    expect(of("art:1")).toEqual([["2022-03-01", null, "A"]]);
    expect(of("art:2")).toEqual([["2022-03-01", "2023-01-01", "B"], ["2023-01-01", "2024-01-01", "B2"]]);
  });

  it("an edition without text ends the previous one and starts a gap; same text after the gap is a new revision", () => {
    const revs = foldEditions([
      ed("1994-11-30", [["art:1", "old"]]),
      ed("2017-01-01", null),
      ed("2022-03-01", [["art:1", "old"]]),
    ]);
    expect(revs.map((r) => [r.validFrom, r.validTo])).toEqual([["1994-11-30", "2017-01-01"], ["2022-03-01", null]]);
  });

  it("a path repeated inside one edition is taken once", () => {
    expect(foldEditions([ed("2022-03-01", [["art:1/item:1", "x"], ["art:1/item:1", "y"]])])).toHaveLength(1);
  });

  it("dedupeByDate keeps the fullest edition of a day, text-ready preferred", () => {
    const r = (redid: number, date: string, seq: number, ready: boolean): ActualRedaction => ({ redid, date, seq, ready, caption: "", initial: false, current: false });
    const picked = dedupeByDate([r(1, "2025-08-01", 145, true), r(2, "2025-08-01", 150, true), r(3, "2025-09-01", 151, false), r(4, "2025-09-01", 152, false), r(5, "2026-01-01", 153, true), r(6, "2026-01-01", 154, false)]);
    expect(picked.map((x) => x.redid)).toEqual([2, 4, 5]);
  });

  it("textGaps lists periods without text from the cut-off date", () => {
    const eds = [
      { date: "1994-11-30", ready: true },
      { date: "2016-12-28", ready: false },
      { date: "2018-05-23", ready: false },
      { date: "2022-03-01", ready: true },
      { date: "2023-01-01", ready: true },
    ];
    expect(textGaps(eds, "2017-01-01", "2026-11-08")).toEqual([{ from: "2016-12-28", to: "2022-03-01" }]);
    expect(textGaps([...eds, { date: "2025-01-01", ready: false }], "2017-01-01", "2026-11-08").at(-1)).toEqual({ from: "2025-01-01", to: null });
  });
});

describe("actual.pravo.gov.ru client (fake fetch, no network)", () => {
  let cacheDir: string;
  beforeAll(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "actual-"));
  });
  afterAll(() => rm(cacheDir, { recursive: true, force: true }));

  const clock = () => {
    const c = { t: 1_000_000, sleeps: [] as number[], now: () => c.t, sleep: async (ms: number) => { c.sleeps.push(ms); c.t += ms; } };
    return c;
  };
  const cfg = () => ({ ...actualConfigFromEnv({}), cacheDir, minIntervalMs: 1500, maxRetries: 2 });

  it("search keeps only exact numbers; the list is mapped, sorted, cached; a request waits for its slot", async () => {
    const search = await fixture("search-51-fz.json");
    const list = await fixture("redactions-gk1.json");
    const urls: string[] = [];
    const startedAt: number[] = [];
    let flaky = 0;
    const c = clock();
    const fakeFetch: FetchLike = async (url, init) => {
      urls.push(url);
      startedAt.push(c.now());
      expect(init?.headers?.["User-Agent"]).toMatch(/lawyerAI/);
      if (url.includes("attrsearch") && flaky++ === 0) return { ok: false, status: 503, text: async () => "" };
      return { ok: true, status: 200, text: async () => (url.includes("attrsearch") ? search : list) };
    };
    const client = createActualClient(cfg(), fakeFetch, c);
    const docs = await client.searchByNumber("51-ФЗ");
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ number: "51-ФЗ", date: "1994-11-30", state: "Действует с изменениями" });
    expect(urls[0]).toContain("/attrsearch/?bpa=ebpi&q=");
    expect(urls).toHaveLength(2); // one retry after the 503

    const reds = await client.listRedactions(docs[0]!.hash);
    expect(reds[0]).toMatchObject({ date: "1994-11-30", initial: true, ready: true });
    expect(reds.find((r) => r.date === "2019-01-01")).toMatchObject({ ready: false, seq: 105 });
    expect(reds.at(-1)).toMatchObject({ date: "2026-10-23", current: true, ready: true, seq: 159 });
    expect(reds.map((r) => r.date)).toEqual([...reds.map((r) => r.date)].sort());
    // every request started at least minIntervalMs after the previous one
    expect(startedAt.slice(1).every((t, i) => t - startedAt[i]! >= 1500)).toBe(true);

    const before = urls.length;
    await client.listRedactions(docs[0]!.hash);
    await client.searchByNumber("51-ФЗ");
    expect(urls).toHaveLength(before); // served from the disk cache
  });

  it("a 404 is fatal (no retries); an API error field is reported", async () => {
    let calls = 0;
    const client = createActualClient({ ...cfg(), cacheDir: join(cacheDir, "x") }, async () => (calls++, { ok: false, status: 404, text: async () => "" }), clock());
    await expect(client.listRedactions("abc")).rejects.toThrow(/HTTP 404/);
    expect(calls).toBe(1);
    const client2 = createActualClient({ ...cfg(), cacheDir: join(cacheDir, "y") }, async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: "нет такого" }) }), clock());
    await expect(client2.listRedactions("abc")).rejects.toThrow(/нет такого/);
  });
});

describe("offline import from the disk cache", () => {
  let cacheDir: string;
  let ctx: Awaited<ReturnType<typeof createTestDb>>;
  const act: CatalogAct = {
    externalId: "ТЕСТ РФ", kind: "code", title: "Тестовый кодекс", shortTitle: "ТЕСТ РФ", number: "1-ФЗ", adoptedAt: "2000-01-01", citedBy: [],
    docs: [{ number: "1-ФЗ", date: "2000-01-01" }],
  };
  const put = async (file: string, body: unknown) => {
    const full = join(cacheDir, file);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, JSON.stringify(body));
    await utimes(full, new Date("2026-11-08"), new Date("2026-11-08")); // far older than any time to live
  };
  const importOffline = (today: string) => {
    const client = createActualClient({ ...actualConfigFromEnv({}), cacheDir, offline: true });
    const source = createActualPravoSource({ client, catalog: [act], today, log: () => {} });
    return ingestLegislation({ jurisdiction: "ru", fromCache: true }, { db: ctx.db, registry: testRegistry("ru", plugin), source });
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", () => {
      throw new Error("network access in an offline import");
    });
    cacheDir = await mkdtemp(join(tmpdir(), "actual-offline-"));
    ctx = await createTestDb("ru", { name: "РФ", language: "ru", ftsConfig: "russian" });
    const edition = { contentcomplete: true, hascontent: true };
    await put(`search/${encodeURIComponent("1-ФЗ")}-0.json`, { docs: [{ docid: 1, dochash: "h1", docpass0number: "1-ФЗ", docpass0date: "20000101" }] });
    await put("doc/h1/redactions.json", {
      redactions: [
        { redid: 3, reddate: "20220301", redcaption: "1. на 01.03.2022", actual: true, ...edition },
        { redid: 4, reddate: "20261201", redcaption: "2. на 01.12.2026", ...edition }, // announced, its text was not downloaded
      ],
    });
    await put("doc/h1/3.json", { redtext: '<body><p class="H">Статья 1. Предмет</p><p>1. Текст.</p></body>' });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await ctx.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  it("fails on a file that is not in the cache instead of downloading it, and writes nothing of the act", async () => {
    const stats = await importOffline("2026-12-29");
    expect(stats.acts).toBe(0);
    expect(stats.errors[0]!.error).toMatch(/edition of 2026-12-01 is not in the cache and the network is off .*4\.json/);
    expect(await ctx.db.select().from(provisions)).toEqual([]);
  });

  it("imports everything that was in force when the cache was filled, however old the files are", async () => {
    expect(await importOffline("2026-11-08")).toMatchObject({ acts: 1, revisions: 2, errors: [] });
    expect(await importOffline("2026-11-08")).toMatchObject({ acts: 1, revisions: 0, errors: [], changes: [] });
  });
});

describe("pravo-actual source -> acts/provisions (PGlite)", () => {
  const act: CatalogAct = {
    externalId: "ТЕСТ РФ", kind: "code", title: "Тестовый кодекс", shortTitle: "ТЕСТ РФ", number: "1-ФЗ", adoptedAt: "2000-01-01", citedBy: [],
    docs: [{ number: "1-ФЗ", date: "2000-01-01" }],
  };
  const html = (art333: string) => `<html><body><p class="H">Статья 333. Уменьшение неустойки</p><p>1. ${art333}</p><p>2. Вторая часть.</p><p class="H">Статья 334. Другая</p><p>Текст.</p></body></html>`;
  const reds: ActualRedaction[] = [
    { redid: 1, date: "2000-01-01", seq: 1, ready: true, initial: true, current: false, caption: "1. исходная" },
    { redid: 2, date: "2018-01-01", seq: 2, ready: false, initial: false, current: false, caption: "2. на 01.01.2018 (текст не готов)" },
    { redid: 3, date: "2022-03-01", seq: 3, ready: true, initial: false, current: false, caption: "3. на 01.03.2022 (№ 5-ФЗ)" },
    { redid: 4, date: "2024-05-01", seq: 4, ready: true, initial: false, current: true, caption: "4. на 01.05.2024 (№ 9-ФЗ), актуальная" },
  ];
  const texts: Record<number, string> = { 1: html("Начальная."), 3: html("Версия 2022."), 4: html("Версия 2024.") };
  const client: ActualClient = {
    config: actualConfigFromEnv({}),
    searchByNumber: async () => [{ docid: 1, hash: "h1", names: "Тестовый кодекс", passing: "", number: "1-ФЗ", date: "2000-01-01", state: "Действует" }],
    listRedactions: async () => reds,
    redactionHtml: async (_h, r) => texts[r.redid]!,
  };
  let ctx: Awaited<ReturnType<typeof createTestDb>>;
  const registry = () => testRegistry("ru", { ...plugin, legislation: [createActualPravoSource({ client, catalog: [act], today: "2026-11-08", log: () => {} })] });
  beforeAll(async () => {
    ctx = await createTestDb("ru", { name: "РФ", language: "ru", ftsConfig: "russian" });
  });
  afterAll(() => ctx.close());

  it("imports; a decision date picks the wording in force, a gap date finds nothing; re-import is a no-op", async () => {
    const stats = await ingestLegislation({ jurisdiction: "ru", sourceId: "pravo-actual" }, { db: ctx.db, registry: registry() });
    expect(stats.errors).toEqual([]);
    expect(stats.acts).toBe(1);

    const args = { jurisdiction: "ru", actId: "ТЕСТ РФ", path: "art:333/part:1" };
    const text = async (date: string) => {
      const hit = await resolveProvision({ ...args, date }, { db: ctx.db });
      if (!hit) return null;
      const rows = await ctx.db.select().from(provisions);
      return rows.find((r) => r.id === hit.provisionId)?.text;
    };
    expect(await text("2022-03-01")).toMatch(/Версия 2022/);
    expect(await text("2023-12-31")).toMatch(/Версия 2022/);
    expect(await text("2024-05-01")).toMatch(/Версия 2024/);
    expect(await text("2026-01-01")).toMatch(/Версия 2024/);
    expect(await text("2020-01-01")).toBeNull(); // portal has no text for 2018–2022: nothing is guessed
    expect(await text("2001-01-01")).toMatch(/Начальная/); // the initial text is true until the first undocumented edition

    // art. 334 never changed: one revision per ready run, merged across 2022 -> 2024
    const rows = await ctx.db.select().from(provisions);
    expect(rows.filter((r) => r.path === "art:334").map((r) => [r.validFrom, r.validTo])).toEqual(
      expect.arrayContaining([["2022-03-01", null]]),
    );
    const again = await ingestLegislation({ jurisdiction: "ru", sourceId: "pravo-actual" }, { db: ctx.db, registry: registry() });
    expect(again.errors).toEqual([]);
    expect(again.revisions).toBe(0);
    expect(planRevisions([], []).inserts).toEqual([]);
  });

  it("explains the limitation in acts.metadata", async () => {
    const { acts } = await import("@/core/db/schema");
    const [row] = await ctx.db.select().from(acts);
    expect(row?.metadata).toMatchObject({
      source: "actual.pravo.gov.ru",
      editions: { total: 4, loaded: 3, firstTextDate: "2000-01-01" },
      textGaps: [{ doc: "1-ФЗ", from: "2018-01-01", to: "2022-03-01" }],
    });
    expect(String(row?.metadata.limitations)).toMatch(/01\.03\.2022/);
  });
});
