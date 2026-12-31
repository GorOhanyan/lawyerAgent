/** The archive sources parse a saved page once per import. */
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PracticeSource, PracticeSourceListOptions, RawDecision } from "@/plugins/registry";
import { createKadSource } from "./kad-archive";
import { parseKadCard } from "./kad-parse";
import { createSudactArchiveSource } from "./sudact-archive";
import { parseDocPage } from "./sudact-parse";

vi.mock("./kad-parse", { spy: true });
vi.mock("./sudact-parse", { spy: true });

const fixture = (name: string) => join(import.meta.dirname, "__fixtures__", name);
const importAll = async (source: PracticeSource, opts: PracticeSourceListOptions) => {
  const out: RawDecision[] = [];
  for await (const ref of source.list(opts)) out.push(await source.fetch(ref));
  return out;
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "archive-reads-"));
  vi.clearAllMocks();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

it("sudact-archive: a page parsed to decide on the category is not parsed again by fetch", async () => {
  await copyFile(fixture("sudact/doc-appeal.html"), join(dir, "page.html"));
  const entry = (id: string) => ({
    id, url: `https://sudact.ru/regular/doc/${id}/`, file: "page.html", fetchedAt: "2026-11-08T00:00:00.000Z",
    topics: ["mnimye-sdelki"], sections: [], meta: { title: "", category: "Споры о сделках", warnings: [] },
  });
  await writeFile(join(dir, "docs.jsonl"), ["A", "B", "C"].map((id) => `${JSON.stringify(entry(id))}\n`).join(""));

  const source = createSudactArchiveSource();
  const decisions = await importAll(source, { dir });
  expect(decisions.map((d) => d.externalId)).toEqual(["A", "B", "C"]);
  expect(parseDocPage).toHaveBeenCalledTimes(3);
  // the same as a fetch that has to read the page itself
  expect(await source.fetch({ externalId: "B", url: entry("B").url, path: join(dir, "page.html") })).toEqual(decisions[1]);

  vi.mocked(parseDocPage).mockClear();
  expect(await importAll(source, { dir, limit: 1 })).toHaveLength(1);
  expect(parseDocPage).toHaveBeenCalledTimes(1);
});

it("kad: documents of one case share one reading of the card, a new listing reads it again", async () => {
  const caseId = "case-1";
  const html = await readFile(fixture("kad/card.html"), "utf8");
  const documents = parseKadCard(html, "https://kad.arbitr.ru").documents;
  expect(documents.length).toBeGreaterThan(1);
  await mkdir(join(dir, "cases"));
  await mkdir(join(dir, "documents", caseId), { recursive: true });
  await writeFile(join(dir, "cases", `${caseId}.html`), html);
  for (const doc of documents) {
    const textFile = `documents/${caseId}/${doc.id}.txt`;
    const entry = {
      id: `${caseId}:${doc.id}`, caseId, url: doc.url, file: "", textFile, sha256: "", bytes: 1, fetchedAt: "2026-11-08T00:00:00.000Z",
      title: doc.title, docType: doc.docType, court: "", textStatus: "text", domain: "civil/land",
      meta: { caseNumber: "А40-12345/2025", court: "Арбитражный суд города Москвы" },
    };
    await writeFile(join(dir, textFile), "Дело А40-12345/2025\n15 марта 2025 года\nаренда земли");
    await writeFile(join(dir, textFile.replace(".txt", ".pdf.json")), JSON.stringify(entry));
    await writeFile(join(dir, "documents.jsonl"), `${JSON.stringify(entry)}\n`, { flag: "a" });
  }

  const source = createKadSource();
  vi.mocked(parseKadCard).mockClear();
  const first = await importAll(source, { dir });
  expect(first).toHaveLength(documents.length);
  expect(parseKadCard).toHaveBeenCalledTimes(1);
  expect(await importAll(source, { dir })).toEqual(first);
  expect(parseKadCard).toHaveBeenCalledTimes(2);
});
