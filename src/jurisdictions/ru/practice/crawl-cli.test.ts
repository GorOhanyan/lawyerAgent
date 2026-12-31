import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCrawlKad } from "../../../../scripts/crawl-kad";
import { runCrawlSudact } from "../../../../scripts/crawl-sudact";
import { writeSampleCorpus } from "../../../../scripts/sample-corpus";
import { findDate } from "./document-meta";

const stats = (errors: { ref: string; error: string }[]) => async () => ({ fetched: 1, inserted: 0, duplicates: 0, errors, linkedGroups: 0 });
const runs = [
  ["crawl-kad", runCrawlKad],
  ["crawl-sudact", runCrawlSudact],
] as const;

describe.each(runs)("%s", (_name, run) => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "crawl-cli-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const argv = () => ["--report", "--import", "--dir", dir];
  const log = () => undefined;

  it("--import exits with 1 when a document failed", async () => {
    expect(await run(argv(), { log, ingest: stats([{ ref: "x", error: "boom" }]) })).toBe(1);
    expect(await run(argv(), { log, ingest: stats([]) })).toBe(0);
  });

  it("refuses a --max-docs that is not a number instead of downloading without a limit", async () => {
    await expect(run(["--dir", dir, "--max-docs", "ten"], { log })).rejects.toThrow(/--max-docs/);
  });
});

describe("sample corpus", () => {
  it("prints in every decision the date that its sidecar gives", async () => {
    const root = await mkdtemp(join(tmpdir(), "sample-"));
    try {
      const corpus = await writeSampleCorpus(root);
      for (const folder of Object.values(corpus.practice)) {
        const file = join(folder, "001.txt");
        const side = JSON.parse(await readFile(`${file}.meta.json`, "utf8")) as { decisionDate: string };
        expect(findDate(await readFile(file, "utf8"))).toBe(side.decisionDate);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
