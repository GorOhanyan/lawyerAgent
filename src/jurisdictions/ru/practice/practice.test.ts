import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/core/db";
import { ingestPractice } from "@/core/ingest/practice";
import { makeDocx, makeRtf } from "@/core/ingest/practice/testing";
import { createTestDb } from "@/core/ingest/practice/testing";
import type { AnyDb } from "@/core/ingest/practice/store";
import { getRegistry } from "@/plugins/registry";
import { extractDecisionMeta, findDate } from "./document-meta";
import { createHttpClient, SourceDisabledError } from "./http";
import { createHttpSource } from "./http-sources";

const registry = getRegistry();
const enc = (s: string) => new TextEncoder().encode(s);

const BODY = "Суд, исследовав материалы дела, установил, что границы земельного участка не согласованы со смежным землепользователем. ".repeat(20);
const kplus = (title: string, extra = "") =>
  [title, "Московский городской суд", extra, BODY, "Документ предоставлен КонсультантПлюс", "www.consultant.ru", "Дата сохранения: 01.02.2024"].join("\n\n");

describe("extractDecisionMeta", () => {
  it("parses a К+ appeal title with the first-instance number in parentheses", () => {
    const m = extractDecisionMeta("Апелляционное определение Московского городского суда от 12.03.2023 N 33-1234/2023 (2-777/2022)\n\nТекст");
    expect(m).toMatchObject({
      caseNumber: "33-1234/2023",
      decisionDate: "2023-03-12",
      instance: "appeal",
      docType: "апелляционное определение",
      relatedCaseNumbers: ["2-777/2022"],
    });
    expect(m.court).toMatch(/Московского городского суда/);
    expect(m.courtCode).toBe("appeal_general");
  });

  it("parses a Гарант title and arbitration numbers", () => {
    const m = extractDecisionMeta("Постановление Арбитражного суда Московского округа от 5 июня 2023 г. по делу N А40-12345/2022\n");
    expect(m).toMatchObject({ caseNumber: "А40-12345/2022", decisionDate: "2023-06-05", instance: "cassation" });
  });

  it("parses a court-style header (first instance)", () => {
    const m = extractDecisionMeta(
      "РЕШЕНИЕ\nИменем Российской Федерации\n«15» февраля 2023 года Люберецкий городской суд Московской области\nДело № 2-1234/2023",
    );
    expect(m).toMatchObject({ caseNumber: "2-1234/2023", decisionDate: "2023-02-15", docType: "решение", instance: "first" });
  });

  it("findDate rejects impossible dates", () => {
    expect(findDate("31.02.2023")).toBeUndefined();
    expect(findDate("от 2023-07-09")).toBe("2023-07-09");
  });
});

describe("folder import end-to-end (PGlite)", () => {
  let dir: string;
  let db: AnyDb;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    dir = await mkdtemp(join(tmpdir(), "t2-ingest-"));
    await mkdir(join(dir, "sub"));
    const first = kplus("Решение Люберецкого городского суда от 10.01.2023 N 2-777/2022").replace("Московский городской суд", "Люберецкий городской суд");
    await writeFile(join(dir, "first.txt"), first);
    await writeFile(join(dir, "sub", "first-copy.html"), `<html><body>${first.split("\n\n").map((p) => `<p>${p}</p>`).join("")}</body></html>`);
    await writeFile(
      join(dir, "appeal.txt"),
      kplus("Апелляционное определение Московского городского суда от 12.03.2023 N 33-1234/2023 (2-777/2022)", "Жалоба на решение Люберецкого городского суда."),
    );
    await writeFile(join(dir, "no-number.txt"), "Какой-то текст без реквизитов, который невозможно привязать к делу.");
    await writeFile(join(dir, "no-number.txt.meta.json"), JSON.stringify({ decisionDate: "2023-01-02" }));
    await writeFile(join(dir, "sidecar.rtf"), makeRtf(["Определение без заголовка", BODY]));
    await writeFile(
      join(dir, "sidecar.rtf.meta.json"),
      JSON.stringify({ caseNumber: "33-9/2023", decisionDate: "2023-04-01", court: "Верховный суд Республики Крым", instance: "appeal" }),
    );
    await writeFile(join(dir, "notes.docx"), makeDocx(["не судебное дело"])); // no number/date -> error
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await close();
  });

  it("imports, dedups copies in other formats, links instances, reports errors", async () => {
    const stats = await ingestPractice({ jurisdiction: "ru", domain: "civil/land", sourceId: "consultant", dir }, { db, registry });
    expect(stats.fetched).toBe(6);
    expect(stats.inserted).toBe(3); // first, appeal, sidecar.rtf
    expect(stats.duplicates).toBe(1); // html copy of the first decision
    expect(stats.errors.map((e) => e.ref).sort()).toEqual(["no-number.txt", "notes.docx"]);
    expect(stats.linkedGroups).toBe(1);

    const rows = await db.select().from(schema.decisions);
    expect(rows).toHaveLength(3);
    const byNum = Object.fromEntries(rows.map((r) => [r.caseNumber, r]));
    expect(byNum["33-1234/2023"]!.caseGroupId).toBe(byNum["2-777/2022"]!.id);
    expect(byNum["33-9/2023"]!.caseGroupId).toBe(byNum["33-9/2023"]!.id);
    expect(byNum["33-1234/2023"]!.text).not.toContain("КонсультантПлюс");
    expect(byNum["33-1234/2023"]).toMatchObject({ instance: "appeal", decisionDate: "2023-03-12", courtCode: "appeal_general" });
    expect(byNum["33-1234/2023"]!.metadata).toMatchObject({ vendor: "consultant", relatedCaseNumbers: ["2-777/2022"] });

    const chunkRows = await db.select().from(schema.chunks).where(eq(schema.chunks.decisionId, byNum["2-777/2022"]!.id));
    expect(chunkRows.length).toBeGreaterThan(1);
    const [src] = await db.select().from(schema.sources);
    expect(src).toMatchObject({ code: "consultant", kind: "practice" });
    expect(src!.lastSyncedAt).not.toBeNull();
  });

  it("second run adds nothing", async () => {
    const stats = await ingestPractice({ jurisdiction: "ru", domain: "civil/land", sourceId: "consultant", dir }, { db, registry });
    expect(stats.inserted).toBe(0);
    expect(stats.duplicates).toBe(4);
    expect((await db.select().from(schema.decisions)).length).toBe(3);
    expect((await db.select().from(schema.sources)).length).toBe(1);
  });

  it("requires --dir for folder sources", async () => {
    await expect(ingestPractice({ jurisdiction: "ru", domain: "civil/land" }, { db, registry })).rejects.toThrow(/--dir/);
  });
});

describe("http skeletons (no network)", () => {
  it("are disabled unless PRACTICE_<ID>_ENABLED is set", async () => {
    for (const id of ["sudact", "sudrf", "kad"]) {
      const src = registry.practiceSource("ru", id);
      await expect(src.list({})[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(SourceDisabledError);
    }
  });

  it("rate-limits, retries 429 and honours the env switch", async () => {
    let t = 0;
    const sleeps: number[] = [];
    const calls: number[] = [];
    const responses = [429, 200, 200];
    const client = createHttpClient({
      id: "sudact",
      env: { PRACTICE_SUDACT_ENABLED: "true", PRACTICE_HTTP_MIN_INTERVAL_MS: "1000" },
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      fetchImpl: (async () => {
        calls.push(t);
        const status = responses.shift()!;
        return new Response(status === 200 ? "ok" : "slow down", { status, headers: status === 429 ? { "retry-after": "3" } : {} });
      }) as typeof fetch,
    });
    expect(new TextDecoder().decode((await client.get("https://example.test/a")).bytes)).toBe("ok");
    await client.get("https://example.test/b");
    // request starts are >= 1000 ms apart, 429 waited for Retry-After
    for (let i = 1; i < calls.length; i++) expect(calls[i]! - calls[i - 1]!).toBeGreaterThanOrEqual(1000);
    expect(sleeps).toContain(3000);
    expect(() => createHttpClient({ id: "kad", env: {} }).assertEnabled()).toThrow(/PRACTICE_KAD_ENABLED/);
  });

  it("sudact lists a topic's decisions and builds them from the live markup (fixtures) through the injected client", async () => {
    const fixture = (n: string) => readFileSync(new URL(`./__fixtures__/sudact/${n}.html`, import.meta.url), "utf8");
    const urls: string[] = [];
    const client = createHttpClient({
      id: "sudact",
      env: { PRACTICE_SUDACT_ENABLED: "1", PRACTICE_HTTP_MIN_INTERVAL_MS: "0" },
      fetchImpl: (async (u: string | URL) => {
        urls.push(String(u));
        const s = String(u);
        const body = s.includes("/regular/doc/") ? fixture("doc-first-instance-housing") : s.includes("page=3") ? "<html><body><h1>Пусто</h1></body></html>" : fixture("topic-page-2");
        return new Response(enc(body), { status: 200 });
      }) as typeof fetch,
    });
    const { sudactHooks } = await import("./http-sources");
    const src = createHttpSource({ id: "sudact", name: "t", hooks: sudactHooks, client });
    const refs: { externalId: string; url?: string }[] = [];
    for await (const r of src.list({ query: "po-tszh" })) refs.push(r);
    expect(refs).toHaveLength(20); // pages 1 and 2 (the same fixture twice); page 3 is empty and ends the paging
    expect(urls[0]).toBe("https://sudact.ru/practice/po-tszh/");
    expect(urls[1]).toBe("https://sudact.ru/practice/po-tszh/?page=2");
    const d = await src.fetch(refs[0]!);
    expect(d).toMatchObject({
      caseNumber: "2-17482/2024",
      decisionDate: "2026-04-30",
      instance: "first",
      court: "Одинцовский городской суд",
      region: "Московская область",
      url: refs[0]!.url,
    });
  });
});
