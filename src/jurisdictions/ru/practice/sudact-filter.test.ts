import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSudactArchiveSource, excludedReason } from "./sudact-archive";
import { readManifest, type ManifestEntry } from "./sudact-crawler";
import { nonCivilReason, titleCaseNumber } from "./sudact-filter";
import { parseDocPage } from "./sudact-parse";
import { domainForTopics } from "./sudact-topics";

const fx = (name: string) => readFileSync(new URL(`./__fixtures__/sudact/${name}.html`, import.meta.url), "utf8");

describe("non-civil filter on real sudact pages", () => {
  it("VY549cbxH1X2: КоАП review under civil-code topics is dropped", async () => {
    const d = await parseDocPage(fx("doc-koap"));
    expect(d.category).toBe("Административные правонарушения");
    expect(nonCivilReason(d)).toBe("koap");
  });

  it("criminal case (УК) is dropped", async () => {
    const d = await parseDocPage(fx("doc-criminal"));
    expect(nonCivilReason(d)).toBe("criminal");
  });

  it("administrative court case (КАС, 2а-) is dropped", async () => {
    const d = await parseDocPage(fx("doc-kas"));
    expect(titleCaseNumber(d.title)).toMatch(/^2А-/i);
    expect(nonCivilReason(d)).toBe("kas");
  });

  it("civil decisions are kept", async () => {
    for (const name of ["doc-first-instance-housing", "doc-appeal", "doc-first-instance-copy"]) {
      expect(nonCivilReason(await parseDocPage(fx(name))), name).toBeUndefined();
    }
  });
});

describe("nonCivilReason rules", () => {
  it("mixed category: only КАС numbers are dropped", () => {
    const c = "Гражданские и административные";
    expect(nonCivilReason({ category: c, title: "Решение № 2А-63/2021 от 21 мая 2021 г." })).toBe("kas");
    expect(nonCivilReason({ category: c, title: "Апелляционное определение № 33а-5/2026 от 1 мая 2026 г." })).toBe("kas");
    expect(nonCivilReason({ category: c, title: "Апелляционное определение № 33-5/2026 от 1 мая 2026 г." })).toBeUndefined();
    expect(nonCivilReason({ category: c, title: "Решение № 2-12/2026 от 1 мая 2026 г." })).toBeUndefined();
  });

  it("civil label wins over odd numbers", () => {
    expect(nonCivilReason({ category: "Гражданское", title: "Апелляционное определение № 02А-0048/2025 33-1/2026 от 1 мая 2026 г." })).toBeUndefined();
    expect(nonCivilReason({ category: "Гражданское", title: "Апелляционное определение № 33АП-1/2026 от 1 мая 2026 г." })).toBeUndefined();
  });

  it("administrative label: КоАП reviews vs КАС", () => {
    expect(nonCivilReason({ category: "Административное", title: "Решение № 12-619/2023 от 30 октября 2023 г." })).toBe("koap");
    expect(nonCivilReason({ category: "Административное", title: "Решение № 2-12595/2023 2А-1553/2024 от 26 февраля 2024 г." })).toBe("kas");
  });

  it("unknown category: number, then the text head; otherwise kept", () => {
    const category = "> о взыскании невыплаченной заработной платы";
    expect(nonCivilReason({ category, title: "Решение № 2-1/2026" })).toBeUndefined();
    expect(nonCivilReason({ category, title: "Решение № 2а-1/2026" })).toBe("kas");
    expect(nonCivilReason({ category, title: "Решение № 5-1/2026" })).toBe("koap");
    expect(nonCivilReason({ category, title: "Решение № 2-1/2026" }, "ПРИГОВОР Именем РФ подсудимый ...")).toBe("criminal");
    expect(nonCivilReason({ category, title: "Решение № 2-1/2026" }, "по делу об административном правонарушении")).toBe("koap");
    expect(nonCivilReason({ category, title: "Решение № 2-1/2026" }, "о взыскании заработной платы")).toBeUndefined();
  });

  it("docType приговор is always criminal", () => {
    expect(nonCivilReason({ category: "", docType: "приговор", title: "Приговор № 1-1/2026" })).toBe("criminal");
  });
});

describe("domain priority", () => {
  it("one decision = one domain: inheritance > family > labor > consumer > land > housing > contracts", () => {
    expect(domainForTopics(["po-kreditam-po-kreditnym-dogovoram-banki-bankovski", "nedostojnyj-naslednik"])).toBe("civil/inheritance");
    expect(domainForTopics(["zloupotreblenie-pravom", "po-razvodu"])).toBe("civil/family");
    expect(domainForTopics(["po-tszh", "zloupotreblenie-pravom"])).toBe("civil/housing");
    expect(domainForTopics(["po-zashite-prav-potrebitelej", "po-vosstanovleniyu-na-rabote"])).toBe("civil/labor");
    expect(domainForTopics(["mnimye-sdelki", "po-narusheniyam-pdd"])).toBe("civil/contracts");
  });

  it("the broad common-property topic yields to any other topic", () => {
    expect(domainForTopics(["obshaya-sobstvennost-opredelenie-dolej-v-obshej-so"])).toBe("civil/inheritance");
    expect(domainForTopics(["obshaya-sobstvennost-opredelenie-dolej-v-obshej-so", "priznanie-pomesheniya-zhilym-pomesheniem"])).toBe("civil/housing");
    expect(domainForTopics(["obshaya-sobstvennost-opredelenie-dolej-v-obshej-so", "po-razvodu"])).toBe("civil/family");
  });
});

describe("archive source over a live-written manifest", () => {
  const entry = (id: string, file: string, category: string, topics: string[], title: string): ManifestEntry => ({
    id,
    url: `https://sudact.ru/regular/doc/${id}/`,
    file: `raw/${file}.html`,
    sha256: "x",
    bytes: 1,
    fetchedAt: "2026-11-08T00:00:00.000Z",
    topics,
    sections: ["civil-code"],
    domain: null,
    meta: { title, category, warnings: [] },
  });

  it("skips non-civil decisions and a torn last line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sudact-filter-"));
    try {
      await mkdir(join(dir, "raw"));
      const koap = entry("VY549cbxH1X2", "doc-koap", "Административные правонарушения", ["mnimye-sdelki"], "Решение № 30-2-731/2026 от 29 апреля 2026 г.");
      const civil = entry("CIVIL1", "doc-appeal", "Гражданское", ["mnimye-sdelki"], "Решение № 2-1/2026 от 29 апреля 2026 г.");
      const torn = JSON.stringify(entry("TORN", "x", "Гражданское", ["mnimye-sdelki"], "t"));
      await writeFile(join(dir, "docs.jsonl"), [koap, civil].map((e) => JSON.stringify(e)).join("\n") + "\n" + torn.slice(0, 80));
      expect([...(await readManifest(dir)).keys()].sort()).toEqual(["CIVIL1", "VY549cbxH1X2"]);
      expect(await excludedReason(dir, koap)).toBe("koap");
      const refs: string[] = [];
      for await (const r of createSudactArchiveSource().list({ dir, domain: "civil/contracts" })) refs.push(r.externalId);
      expect(refs).toEqual(["CIVIL1"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
