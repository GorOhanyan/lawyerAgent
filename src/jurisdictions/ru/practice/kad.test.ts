import { readFileSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { ingestPractice } from "@/core/ingest/practice";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb, makePdf } from "@/core/ingest/practice/testing";
import { getRegistry } from "@/plugins/registry";
import { kadArchiveReport } from "../../../../scripts/crawl-kad";
import { createHttpClient, SourceDisabledError, type HttpClient } from "./http";
import { createKadSource, kadRawDecision } from "./kad-archive";
import { crawlKad, KadCrawlBlockedError, readKadManifest, readKadProgress } from "./kad-crawler";
import { domainForKad } from "./kad-domains";
import { KadPageError, kadSearchBody, looksLikeKadBlock, parseKadCard, parseKadSearchResponse } from "./kad-parse";

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/kad/${name}`, import.meta.url), "utf8");
const CASE_ID = "11111111-1111-4111-8111-111111111111";
const TEXT_ID = "22222222-2222-4222-8222-222222222222";
const SCAN_ID = "33333333-3333-4333-8333-333333333333";

function clientFor(fetchImpl: typeof fetch): HttpClient {
  return createHttpClient({
    id: "kad",
    env: {
      PRACTICE_KAD_ENABLED: "true",
      PRACTICE_KAD_BASE_URL: "https://kad.test",
      PRACTICE_HTTP_MIN_INTERVAL_MS: "0",
    },
    fetchImpl,
    maxAttempts: 1,
    sleep: async () => undefined,
  });
}

function fakeSite() {
  const log: { method: string; url: string; body?: string }[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    log.push({ method, url: url.pathname + url.search, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
    if (url.pathname === "/Kad/SearchInstances") {
      return new Response(fixture("search.json"), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === `/Card/${CASE_ID}`) return new Response(fixture("card.html"));
    if (url.pathname.startsWith(`/PdfDocument/${TEXT_ID}/`)) {
      const bytes = makePdf(["DECISION A40-12345/2025", "The land lease debt is recovered."]);
      return new Response(bytes.buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } });
    }
    if (url.pathname.startsWith(`/PdfDocument/${SCAN_ID}/`)) {
      return new Response(makePdf([]).buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, log };
}

describe("kad Caseflow fixtures", () => {
  it("parses search metadata, pagination and participants", () => {
    const page = parseKadSearchResponse(fixture("search.json"));
    expect(page).toMatchObject({ page: 1, pagesCount: 1, totalCount: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      caseId: CASE_ID,
      caseNumber: "А40-12345/2025",
      caseType: "Г",
      court: "Арбитражный суд города Москвы",
      registeredAt: "2025-02-03",
      plaintiffs: [{ name: "ООО «Истец»", inn: "7700000001" }],
      respondents: [{ name: "ООО «Ответчик»", inn: "7700000002" }],
    });
    expect(JSON.parse(kadSearchBody({ page: 2, query: "А40-12345/2025", caseType: "G" }))).toMatchObject({
      Page: 2,
      Count: 25,
      CaseNumbers: ["А40-12345/2025"],
      Sides: [],
    });
  });

  it("parses card documents, dates, courts and document URLs", () => {
    const card = parseKadCard(fixture("card.html"), "https://kad.test");
    expect(card).toMatchObject({ caseNumber: "А40-12345/2025", category: "Гражданское дело" });
    expect(card.documents).toHaveLength(2);
    expect(card.documents[0]).toMatchObject({
      id: TEXT_ID,
      decisionDate: "2025-03-12",
      docType: "Решение",
      court: "Арбитражный суд города Москвы",
      instanceNumber: "А40-12345/2025",
      url: `https://kad.test/PdfDocument/${TEXT_ID}/A40-12345-2025_Reshenie.pdf`,
    });
    expect(card.documents[1]).toMatchObject({ id: SCAN_ID, decisionDate: "2025-03-20" });
  });

  it("recognises anti-bot pages and API failures without trying to bypass them", () => {
    expect(looksLikeKadBlock('<form id="captcha"></form>')).toBe(true);
    expect(() => parseKadCard('<form id="captcha"></form>')).toThrow(KadPageError);
    expect(() => parseKadSearchResponse('{"Success":false,"Message":"blocked","Result":null}')).toThrow(/blocked/);
    expect(() => parseKadSearchResponse("<html>not json</html>")).toThrow(/not JSON/);
  });

  it("maps only recognisable civil topics", () => {
    expect(domainForKad({ caseType: "Г", title: "Договор аренды земельного участка" })).toBe("civil/land");
    expect(domainForKad({ caseType: "Г", title: "Спор о договоре поставки" })).toBe("civil/contracts");
    expect(domainForKad({ caseType: "Б", title: "Договор аренды земельного участка" })).toBeNull();
    expect(domainForKad({ caseType: "Г", title: "Изменение даты судебного разбирательства" })).toBeNull();
  });

  it("works through the live PracticeSource contract with the injected fake site", async () => {
    const site = fakeSite();
    const source = createKadSource(clientFor(site.fetchImpl));
    const refs = [];
    for await (const ref of source.list({ limit: 1 })) refs.push(ref);
    expect(refs).toHaveLength(1);
    const decision = await source.fetch(refs[0]!);
    expect(decision).toMatchObject({
      externalId: `${CASE_ID}:${TEXT_ID}`,
      caseNumber: "А40-12345/2025",
      decisionDate: "2025-03-12",
      court: "Арбитражный суд города Москвы",
      instance: "first",
      metadata: { vendor: "kad", caseId: CASE_ID },
    });
    expect(decision.text).toContain("land lease debt");
  });

  it("is disabled without PRACTICE_KAD_ENABLED", async () => {
    const source = createKadSource(createHttpClient({ id: "kad", env: {}, fetchImpl: fakeSite().fetchImpl }));
    await expect(source.list({})[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(SourceDisabledError);
    expect(getRegistry().practiceSource("ru", "kad").id).toBe("kad");
  });
});

describe("crawlKad", () => {
  it("resumes an interrupted card, caches responses and records scans without text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kad-"));
    try {
      const site = fakeSite();
      const client = clientFor(site.fetchImpl);
      const first = await crawlKad({ dir, client, pages: 1, maxDocs: 1, sleep: async () => undefined });
      expect(first).toMatchObject({ documentsDownloaded: 1, scans: 0, stopped: "maxDocs=1 reached" });
      expect(await readKadProgress(dir)).toEqual({});
      expect((await readKadManifest(dir)).size).toBe(1);

      site.log.length = 0;
      const second = await crawlKad({ dir, client, pages: "all", sleep: async () => undefined });
      expect(second).toMatchObject({ documentsDownloaded: 1, alreadyKnown: 1, scans: 1, casesDownloaded: 1 });
      expect(site.log.filter((entry) => entry.url.includes(TEXT_ID))).toEqual([]);
      expect(site.log.filter((entry) => entry.url.includes(SCAN_ID))).toHaveLength(1);
      expect(site.log.filter((entry) => entry.url.startsWith("/Card/"))).toEqual([]);
      expect(site.log.filter((entry) => entry.url === "/Kad/SearchInstances")).toEqual([]);
      expect((await readKadProgress(dir))[second.queryKey]).toMatchObject({ pagesDone: 1, exhausted: true, totalCount: 1 });

      const manifest = await readKadManifest(dir);
      const textEntry = manifest.get(`${CASE_ID}:${TEXT_ID}`)!;
      const scanEntry = manifest.get(`${CASE_ID}:${SCAN_ID}`)!;
      expect(textEntry).toMatchObject({ textStatus: "text", domain: "civil/land", decisionDate: "2025-03-12" });
      expect(scanEntry.textStatus).toBe("scan");
      expect(scanEntry.textFile).toBeUndefined();
      expect(scanEntry.textError).toMatch(/OCR/);
      expect(await readFile(join(dir, textEntry.textFile!), "utf8")).toContain("land lease debt");
      expect(JSON.parse(await readFile(join(dir, `${scanEntry.file}.json`), "utf8"))).toMatchObject({ id: scanEntry.id });

      site.log.length = 0;
      const third = await crawlKad({ dir, client, pages: 1, sleep: async () => undefined });
      expect(third).toMatchObject({ pagesFetched: 0, documentsDownloaded: 0, alreadyKnown: 0 });
      expect(site.log.map((entry) => entry.url)).toEqual(["/robots.txt"]);

      const report = await kadArchiveReport(dir);
      expect(report).toMatchObject({
        cases: 1,
        documents: 2,
        byCaseType: { Г: 2 },
        byDomain: { "civil/land": 2 },
        byDate: { "2025-03-12": 1, "2025-03-20": 1 },
        text: { withText: 1, scans: 1, unreadable: 0 },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("backs off on captcha and stops with a clear error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kad-"));
    const sleeps: number[] = [];
    try {
      const fetchImpl = (async (input: string | URL) => {
        if (new URL(String(input)).pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
        return new Response('<form id="captcha"></form>');
      }) as typeof fetch;
      await expect(
        crawlKad({
          dir,
          client: clientFor(fetchImpl),
          pages: 1,
          maxBlocked: 2,
          blockBackoffMs: 1000,
          sleep: async (ms) => void sleeps.push(ms),
        }),
      ).rejects.toThrow(KadCrawlBlockedError);
      expect(sleeps).toEqual([1000]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("honours robots.txt instead of requesting a disallowed Caseflow endpoint", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kad-"));
    try {
      const fetchImpl = (async () => new Response("User-agent: *\nDisallow: /\n")) as typeof fetch;
      await expect(crawlKad({ dir, client: clientFor(fetchImpl), pages: 1 })).rejects.toThrow(/robots\.txt disallows/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("kad: the date and court of a document are its own", () => {
  const REGISTERED = "2025-02-03";
  /** The card without the act date of the first document: only the registration date of the instance is left. */
  const undatedCard = fixture("card.html").replace('<p class="case-date">12.03.2025</p>', '<span class="b-reg-date">03.02.2025</span>');

  function site(pdfLines: string[], card = undatedCard) {
    const base = fakeSite();
    return (async (input: string | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === `/Card/${CASE_ID}`) return new Response(card);
      if (path.startsWith(`/PdfDocument/${TEXT_ID}/`)) return new Response(makePdf(pdfLines).buffer as ArrayBuffer);
      return base.fetchImpl(input, init);
    }) as typeof fetch;
  }

  const crawled = async (pdfLines: string[], card?: string) => {
    const dir = await mkdtemp(join(tmpdir(), "kad-date-"));
    await crawlKad({ dir, client: clientFor(site(pdfLines, card)), pages: 1, sleep: async () => undefined });
    return { dir, entry: (await readKadManifest(dir)).get(`${CASE_ID}:${TEXT_ID}`)! };
  };
  const importedDate = async (dir: string) => {
    const source = createKadSource();
    for await (const ref of source.list({ dir })) return (await source.fetch(ref)).decisionDate;
  };

  it("the registration date on the card is not the date of the act", () => {
    expect(parseKadCard(undatedCard).documents[0]!.decisionDate).toBeUndefined();
  });

  it("takes the date printed in the act, and leaves it empty when there is none", async () => {
    for (const [pdf, expected] of [
      [["DECISION A40-12345/2025", "15.03.2025", "land lease"], "2025-03-15"],
      [["DECISION A40-12345/2025", "land lease"], undefined],
    ] as const) {
      const { dir, entry } = await crawled([...pdf]);
      try {
        expect(entry.decisionDate).toBe(expected);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("live fetch does not fall back to the registration date either", async () => {
    const source = createKadSource(clientFor(site(["DECISION A40-12345/2025", "land lease"])));
    for await (const ref of source.list({ limit: 1 })) {
      await expect(source.fetch(ref)).rejects.toThrow(/decision date/);
    }
  });

  it("an archive written earlier with the registration date is repaired on import, without downloading", async () => {
    const { dir, entry } = await crawled(["DECISION A40-12345/2025", "15.03.2025", "land lease"]);
    try {
      const stale = { ...entry, decisionDate: REGISTERED };
      await appendFile(join(dir, "documents.jsonl"), `${JSON.stringify(stale)}\n`);
      await writeFile(join(dir, `${entry.file}.json`), JSON.stringify(stale));
      expect(await importedDate(dir)).toBe("2025-03-15");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an appeal act without a court on the card does not get the court of first instance", async () => {
    const card = fixture("card.html")
      .replace('<p class="case-type">Решение</p>', '<p class="case-type">Постановление апелляционной инстанции</p>')
      .replace('<p class="case-subject"><span>Арбитражный суд города Москвы</span></p>', "");
    const { dir, entry } = await crawled(["DECISION A40-12345/2025", "land lease"], card);
    try {
      expect(entry.court).toBe("Суд не определён");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("kad archive -> ingestPractice (PGlite)", () => {
  let dir: string;
  let db: AnyDb;
  let close: () => Promise<void>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "kad-import-"));
    ({ db, close } = await createTestDb());
    const site = fakeSite();
    await crawlKad({ dir, client: clientFor(site.fetchImpl), pages: 1, sleep: async () => undefined });
  });

  afterAll(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });

  it("imports readable mapped documents once and leaves scans in the archive only", async () => {
    const options = { jurisdiction: "ru", domain: "civil/land", sourceId: "kad", dir };
    const first = await ingestPractice(options, { db });
    expect(first).toMatchObject({ fetched: 1, inserted: 1, duplicates: 0, errors: [] });
    const second = await ingestPractice(options, { db });
    expect(second).toMatchObject({ fetched: 1, inserted: 0, duplicates: 1, errors: [] });
    const rows = await db.select().from(schema.decisions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      externalId: `${CASE_ID}:${TEXT_ID}`,
      domain: "civil/land",
      caseNumber: "А40-12345/2025",
      decisionDate: "2025-03-12",
      court: "Арбитражный суд города Москвы",
      courtCode: "arbitration_first",
      instance: "first",
      metadata: { vendor: "kad", caseId: CASE_ID, textStatus: "text" },
    });
    expect((await readKadManifest(dir)).get(`${CASE_ID}:${SCAN_ID}`)).toMatchObject({ textStatus: "scan" });
    expect(kadRawDecision((await readKadManifest(dir)).get(`${CASE_ID}:${TEXT_ID}`)!, rows[0]!.text).caseNumber).toBe("А40-12345/2025");
  });
});
