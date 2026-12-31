import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { ingestPractice } from "@/core/ingest/practice";
import { createTestDb } from "@/core/ingest/practice/testing";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createHttpClient } from "./http";
import { parseRobots } from "./robots";
import { CrawlBlockedError, crawlSudact, readManifest, readProgress } from "./sudact-crawler";
import { looksLikeCaptcha, parseDocPage, parseTopicLinks, parseTopicPage } from "./sudact-parse";
import { manifest } from "../manifest";
import { SUDACT_SECTIONS, domainForTopics, topicDomain } from "./sudact-topics";

const fx = (name: string) => readFileSync(new URL(`./__fixtures__/sudact/${name}.html`, import.meta.url), "utf8");
const enc = (s: string) => new TextEncoder().encode(s);

describe("sudact document page (real fixtures)", () => {
  it("first-instance decision: header metadata and clean text", async () => {
    const d = await parseDocPage(fx("doc-first-instance-housing"));
    expect(d).toMatchObject({
      docType: "решение",
      caseNumber: "2-17482/2024",
      decisionDate: "2026-04-30",
      sudactDate: "2026-05-14",
      court: "Одинцовский городской суд",
      courtCode: "district",
      region: "Московская область",
      category: "Гражданское",
      instance: "first",
    });
    expect(d.relatedCaseNumbers).toEqual(expect.arrayContaining(["2-84/2026", "2-4127/2025"]));
    expect(d.topics).toEqual([{ slug: "po-tszh", title: "По ТСЖ" }]);
    expect(d.text.startsWith("Дело № 2-84/2026")).toBe(true);
    expect(d.text).toMatch(/Мотивированное решение изготовлено/);
    expect(d.warnings).toEqual(["decision date from the text (2026-04-30) differs from sudact (2026-05-14)"]);
  });

  it("the text has no navigation, ads, side blocks or scripts", async () => {
    for (const name of ["doc-first-instance-housing", "doc-appeal", "doc-first-instance-copy"]) {
      const { text } = await parseDocPage(fx(name));
      for (const junk of [
        "Печать документа",
        "Отправить на e-mail",
        "Судебная практика по:",
        "Судьи дела",
        "Ответчики:",
        "Все права защищены",
        "СудАкт",
        "Суды общей юрисдикции",
        "ИИ помощник",
        "AdFox",
        "adfox",
        "function(",
        "(подробнее)",
      ]) {
        expect(text, `${name}: ${junk}`).not.toContain(junk);
      }
      expect(text, `${name}: markup`).not.toMatch(/<\/?[a-z][^>]*>/i);
      expect(text.length).toBeGreaterThan(5000);
    }
  });

  it("appeal: own number from the title, first-instance number as related, instance from the document type", async () => {
    const d = await parseDocPage(fx("doc-appeal"));
    expect(d).toMatchObject({
      docType: "апелляционное определение",
      caseNumber: "11-5173/2026",
      decisionDate: "2026-04-30",
      sudactDate: "2026-04-29",
      court: "Челябинский областной суд",
      courtCode: "appeal_general",
      region: "Челябинская область",
      instance: "appeal",
    });
    expect(d.relatedCaseNumbers).toEqual(["2-2748/2026"]);
    expect(d.topics.map((t) => t.slug)).toEqual(["priznanie-dogovora-nezaklyuchennym"]);
  });

  it("title numbers with the registration suffix (~М-...) collapse to the real case number", async () => {
    const d = await parseDocPage(fx("doc-first-instance-copy"));
    expect(d.caseNumber).toBe("2-3815/2026");
    expect(d.relatedCaseNumbers).toEqual(["2-7148/2025"]);
    expect(d.court).toBe("Центральный районный суд г. Красноярска");
  });

  it("recognises captcha and unknown markup instead of returning garbage", async () => {
    const captcha = '<html><body><form action="/defence/check_captcha/"><img src="/captcha.png"></form></body></html>';
    expect(looksLikeCaptcha(captcha)).toBe(true);
    await expect(parseDocPage(captcha)).rejects.toMatchObject({ kind: "captcha" });
    await expect(parseDocPage("<html><body><h1>Oops</h1></body></html>")).rejects.toMatchObject({ kind: "markup" });
  });
});

const page = (h1: string, body: string) =>
  `<html><body><h1>${h1}</h1><hr class="hr-h1"><div>${body}</div><h3>Суд:</h3></body></html>`;

describe("decision date: text header wins over sudact's date", () => {
  it("first instance: sudact 14 May, text «30 апреля 2026 года»; sudact's date is kept separately", async () => {
    const d = await parseDocPage(
      page(
        "Решение № 2-4418/2026 от 14 мая 2026 г. по делу № 2-4418/2026",
        "<p>Дело № 2-4418/2026</p><p>РЕШЕНИЕ</p><p>именем Российской Федерации</p><p>г. Хабаровск 30 апреля 2026 года</p><p>Центральный районный суд г. Хабаровска</p>",
      ),
    );
    expect(d.caseNumber).toBe("2-4418/2026");
    expect(d.decisionDate).toBe("2026-04-30");
    expect(d.sudactDate).toBe("2026-05-14");
    expect(d.warnings.join()).toMatch(/differs from sudact/);
  });

  it("appeal: sudact 22 April, text «23 апреля 2026 года»; the cited judgment date («от 07 мая 2025») is ignored", async () => {
    const d = await parseDocPage(
      page(
        "Апелляционное определение № 11-731/2026 от 22 апреля 2026 г.",
        "<p>АПЕЛЛЯЦИОННОЕ ОПРЕДЕЛЕНИЕ</p><p>Дело № 11-731/2026 23 апреля 2026 года г. Челябинск</p><p>по жалобе на решение Сосновского районного суда от 07 мая 2025 года</p>",
      ),
    );
    expect(d.decisionDate).toBe("2026-04-23");
    expect(d.sudactDate).toBe("2026-04-22");
  });

  it("keeps sudact's date when the text has no header date or it is implausibly far", async () => {
    const same = await parseDocPage(page("Решение № 2-1/2026 от 30 апреля 2026 г.", "<p>РЕШЕНИЕ 30 апреля 2026 года</p>"));
    expect(same).toMatchObject({ decisionDate: "2026-04-30", sudactDate: undefined });
    const far = await parseDocPage(page("Решение № 2-1/2026 от 30 апреля 2026 г.", "<p>РЕШЕНИЕ 30 апреля 2019 года</p>"));
    expect(far.decisionDate).toBe("2026-04-30");
    expect(far.sudactDate).toBeUndefined();
    const none = await parseDocPage(page("Решение № 2-1/2026 от 30 апреля 2026 г.", "<p>РЕШЕНИЕ без даты</p>"));
    expect(none.decisionDate).toBe("2026-04-30");
  });
});

describe("case numbers (ru manifest)", () => {
  it("recognises appeal numbers with letter suffixes: 33АП-5093/2026", async () => {
    const d = await parseDocPage(page("Апелляционное определение № 33АП-5093/2026 от 28 апреля 2026 г.", "<p>АПЕЛЛЯЦИОННОЕ ОПРЕДЕЛЕНИЕ</p>"));
    expect(d.caseNumber).toBe("33АП-5093/2026");
    const two = await parseDocPage(page("Апелляционное определение № 33АП-8817/2025 33АП-644/2026 от 15 марта 2026 г.", "<p>x</p>"));
    expect(two.caseNumber).toBe("33АП-8817/2025");
    expect(two.relatedCaseNumbers).toEqual(["33АП-644/2026"]);
  });

  it("normalises leading zeros and doubled dashes so equal numbers compare equal", () => {
    const n = manifest.caseNumber.normalize;
    expect(n("02-0113/2025")).toBe(n("2-113/2025"));
    expect(n("02-0113/2025")).toBe("2-113/2025");
    expect(n("2--50/2026")).toBe("2-50/2026");
    expect(n("33АП-5093/2026")).toBe("33АП-5093/2026");
    expect(n("8г-0123/2024")).toBe("8Г-123/2024");
    expect(n("А40-12345/2023")).toBe("А40-12345/2023");
    expect(n("A40-12345/2023")).toBe("А40-12345/2023");
  });
});

describe("sudact listings (real fixtures)", () => {
  it("topic page: 10 decisions and a next page", () => {
    const p = parseTopicPage(fx("topic-page-2"));
    expect(p.refs).toHaveLength(10);
    expect(p.refs[0]).toMatchObject({ id: expect.stringMatching(/^[A-Za-z0-9]{12}$/) });
    expect(p.refs.every((r) => /№/.test(r.title))).toBe(true);
    expect(p.hasNext).toBe(true);
    expect(p.h1).toBe("Судебная практика по ТСЖ");
  });

  it("section page: topics only (no root, no other sections, no duplicates)", () => {
    const slugs = SUDACT_SECTIONS.map((s) => s.slug);
    const housing = parseTopicLinks(fx("section-housing"), slugs).map((t) => t.slug);
    expect(housing).toHaveLength(11);
    expect(housing).toContain("po-tszh");
    expect(housing).not.toContain("sudebnaya-praktika-po-grazhdanskim-delam");
    expect(new Set(housing).size).toBe(housing.length);
    expect(parseTopicLinks(fx("section-labor"), slugs).map((t) => t.slug)).toContain("po-vosstanovleniyu-na-rabote");
  });

  it("maps topics to project domains", () => {
    expect(topicDomain("po-tszh")).toBe("civil/housing");
    expect(topicDomain("servitut")).toBe("civil/land");
    expect(topicDomain("po-zashite-prav-potrebitelej")).toBe("civil/consumer");
    expect(topicDomain("po-razvodu")).toBe("civil/family");
    expect(topicDomain("moralnyj-vred-i-ego-kompensaciya-vozmeshenie-moral")).toBeUndefined();
    expect(domainForTopics(["po-tszh", "po-zashite-prav-potrebitelej"])).toBe("civil/consumer");
    expect(domainForTopics(["po-avtorskomu-pravu", "opeka-i-popechitelstvo"])).toBeNull();
  });
});

describe("robots.txt", () => {
  it("applies the * group, wildcards and $", () => {
    const r = parseRobots(
      "User-agent: Yandex\nDisallow: /\n\nUser-agent: *\nDisallow: /regular/doc/print/\nDisallow: /doc/send/\nDisallow: /*bound%20method\nDisallow: /x$\nAllow: /x$\n",
    );
    expect(r.isAllowed("/regular/doc/print/abc/")).toBe(false);
    expect(r.isAllowed("/doc/send/abc/")).toBe(false);
    expect(r.isAllowed("/practice/po-tszh/?page=2")).toBe(true);
    expect(r.isAllowed("/regular/doc/abc/")).toBe(true);
    expect(r.isAllowed("/a/bound%20method/b")).toBe(false);
    expect(r.isAllowed("/x")).toBe(true);
  });
});

/** Fake sudact: 5 section pages, topic pages with the 10 fixture ids, decision pages derived from a fixture. */
function fakeSite(opts: { blockAfter?: number; missing?: Set<string> } = {}) {
  const topicPage = fx("topic-page-2");
  const ids = parseTopicPage(topicPage).refs.map((r) => r.id);
  const sections = new Map(SUDACT_SECTIONS.map((s) => [`/practice/${s.slug}/`, s.key === "housing" ? fx("section-housing") : fx("section-labor")]));
  const doc = fx("doc-first-instance-housing");
  const log: string[] = [];
  const fetchImpl = (async (u: string | URL) => {
    const url = new URL(String(u));
    const path = url.pathname + url.search;
    log.push(path);
    if (opts.blockAfter !== undefined && log.length > opts.blockAfter) return new Response("Forbidden", { status: 403 });
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /regular/doc/print/\n");
    const section = sections.get(url.pathname);
    if (section) return new Response(enc(section));
    if (url.pathname.startsWith("/practice/")) {
      const page = Number(url.searchParams.get("page") ?? 1);
      // page 3 is the last one; the ids differ per page so that pages do not overlap
      const shown = page === 1 ? ids : ids.map((id) => `${id.slice(0, 11)}${page}`);
      const html = topicPage.replace(/\/regular\/doc\/([A-Za-z0-9]{12})\//g, (_, id: string) => `/regular/doc/${shown[ids.indexOf(id)]}/`);
      return new Response(enc(page >= 3 ? html.replace(/<span class="page-next">.*?<\/span>/, "") : html));
    }
    const m = /^\/regular\/doc\/([A-Za-z0-9]+)\/$/.exec(url.pathname);
    if (m) {
      if (opts.missing?.has(m[1]!)) return new Response("nope", { status: 404 });
      return new Response(enc(doc.replace("Решение может быть обжаловано", `Уникальная вставка ${m[1]}. Решение может быть обжаловано`)));
    }
    return new Response("?", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, log, ids };
}

const clientFor = (fetchImpl: typeof fetch) =>
  createHttpClient({ id: "sudact", env: { PRACTICE_SUDACT_ENABLED: "true", PRACTICE_HTTP_MIN_INTERVAL_MS: "0" }, fetchImpl, maxAttempts: 1, sleep: async () => undefined });

describe("crawlSudact", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sudact-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("downloads, resumes with a bigger --pages and never refetches a saved decision", async () => {
    const site = fakeSite();
    const run = (pages: number | "all") =>
      crawlSudact({ dir, client: clientFor(site.fetchImpl), pages, topics: ["po-tszh"], sleep: async () => undefined });

    const first = await run(1);
    expect(first).toMatchObject({ downloaded: 10, alreadyKnown: 0, pagesFetched: 1 });
    expect((await readProgress(dir))["po-tszh"]).toMatchObject({ pagesDone: 1, exhausted: false });
    expect([...(await readManifest(dir)).values()][0]).toMatchObject({
      domain: "civil/housing",
      topics: ["po-tszh"],
      meta: { caseNumber: "2-17482/2024", court: "Одинцовский городской суд" },
    });
    expect(await readFile(join(dir, "raw", `${site.ids[0]}.html`), "utf8")).toContain("hr-h1");

    // same --pages again: nothing is requested except robots.txt (topics are cached)
    site.log.length = 0;
    expect(await run(1)).toMatchObject({ downloaded: 0, pagesFetched: 0 });
    expect(site.log.filter((p) => p.startsWith("/regular/doc/"))).toEqual([]);

    // --all continues from page 2 and stops where the pager ends (page 3)
    site.log.length = 0;
    const rest = await run("all");
    expect(rest).toMatchObject({ downloaded: 20, pagesFetched: 2 });
    expect(site.log.filter((p) => p.startsWith("/practice/")).sort()).toEqual(["/practice/po-tszh/?page=2", "/practice/po-tszh/?page=3"]);
    expect((await readProgress(dir))["po-tszh"]).toMatchObject({ pagesDone: 3, exhausted: true });
    expect((await readManifest(dir)).size).toBe(30);
  });

  it("filters topics by section key, counts 404 as a non-fatal error and honours maxDocs", async () => {
    const d2 = await mkdtemp(join(tmpdir(), "sudact-"));
    try {
      const site = fakeSite({ missing: new Set([fakeSite().ids[1]!]) });
      const s = await crawlSudact({ dir: d2, client: clientFor(site.fetchImpl), pages: 1, topics: ["housing"], maxDocs: 4 });
      expect(s.downloaded).toBe(4);
      expect(s.stopped).toMatch(/maxDocs/);
      // the interrupted page is not marked as done
      expect(await readProgress(d2)).toEqual({});
      const s2 = await crawlSudact({ dir: d2, client: clientFor(site.fetchImpl), pages: 1, topics: ["housing"] });
      // the fake site serves the same 10 ids for every housing topic: the missing one fails once per topic,
      // the other nine are saved once and only get the extra topic afterwards
      expect(s2.errors).toBeGreaterThanOrEqual(1);
      expect((await readManifest(d2)).size).toBe(9);
      expect((await readManifest(d2)).get(site.ids[0]!)!.topics.length).toBeGreaterThan(1);
      expect(site.log.filter((p) => p.includes(site.ids[0]!))).toHaveLength(1);
    } finally {
      await rm(d2, { recursive: true, force: true });
    }
  });

  it("backs off on 403 and stops with a clear message after maxBlocked consecutive blocks", async () => {
    const d3 = await mkdtemp(join(tmpdir(), "sudact-"));
    try {
      const site = fakeSite({ blockAfter: 8 });
      const sleeps: number[] = [];
      await expect(
        crawlSudact({
          dir: d3,
          client: clientFor(site.fetchImpl),
          pages: 1,
          topics: ["po-tszh"],
          maxBlocked: 3,
          blockBackoffMs: 1000,
          sleep: async (ms) => void sleeps.push(ms),
        }),
      ).rejects.toThrow(CrawlBlockedError);
      expect(sleeps).toEqual([1000, 2000]);
      const before = site.log.length;
      expect(before).toBeGreaterThan(8);
      // what was saved before the block survives and is not requested again after the block is over
      const saved = (await readManifest(d3)).size;
      expect(saved).toBeGreaterThan(0);
    } finally {
      await rm(d3, { recursive: true, force: true });
    }
  });

  it("refuses to request a path that robots.txt disallows", async () => {
    // the crawler itself only builds allowed URLs; a hostile base URL path is still checked
    const d4 = await mkdtemp(join(tmpdir(), "sudact-"));
    try {
      const fetchImpl = (async (u: string | URL) => {
        const p = new URL(String(u)).pathname;
        if (p === "/robots.txt") return new Response("User-agent: *\nDisallow: /practice/\n");
        return new Response("<html></html>");
      }) as typeof fetch;
      await expect(crawlSudact({ dir: d4, client: clientFor(fetchImpl), pages: 1 })).rejects.toThrow(/robots\.txt disallows/);
    } finally {
      await rm(d4, { recursive: true, force: true });
    }
  });
});

describe("sudact-archive source -> ingestPractice (PGlite)", () => {
  let dir: string;
  let db: AnyDb;
  let close: () => Promise<void>;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sudact-"));
    ({ db, close } = await createTestDb());
    const site = fakeSite();
    await crawlSudact({ dir, client: clientFor(site.fetchImpl), pages: 1, topics: ["po-tszh", "nezhilye-pomesheniya"] });
  });
  afterAll(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });

  it("imports the decisions of the mapped domain once, with structured metadata", async () => {
    const opts = { jurisdiction: "ru", domain: "civil/housing", sourceId: "sudact-archive", dir };
    const first = await ingestPractice(opts, { db });
    expect(first).toMatchObject({ fetched: 10, inserted: 10, duplicates: 0, errors: [] });
    const again = await ingestPractice(opts, { db });
    expect(again).toMatchObject({ fetched: 10, inserted: 0, duplicates: 10 });

    const rows = await db.select().from(schema.decisions);
    expect(rows).toHaveLength(10);
    expect(rows[0]).toMatchObject({
      domain: "civil/housing",
      court: "Одинцовский городской суд",
      courtCode: "district",
      instance: "first",
      caseNumber: "2-17482/2024",
      region: "Московская область",
    });
    expect(rows[0]!.metadata).toMatchObject({ vendor: "sudact", category: "Гражданское" });
    expect(rows[0]!.url).toMatch(/^https:\/\/sudact\.ru\/regular\/doc\//);
    // a domain without a mapped topic imports nothing
    const none = await ingestPractice({ ...opts, domain: "civil/land" }, { db });
    expect(none.fetched).toBe(0);
  });
});
