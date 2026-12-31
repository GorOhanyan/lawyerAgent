/**
 * "sudact-archive": imports decisions that the sudact crawler saved to disk (pnpm crawl:sudact), offline.
 * `--dir` is the archive root (data/sudact); only decisions whose topics map to the requested domain are listed,
 * the rest stays on disk (see sudact-topics.ts). The raw page is re-parsed on every import, so parser fixes apply
 * without re-downloading.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PracticeRef, PracticeSource, PracticeSourceListOptions, RawDecision } from "@/plugins/registry";
import { assembleDecision } from "./folder-source";
import { categoryIsKnown, nonCivilReason, type NonCivilReason } from "./sudact-filter";
import { readManifest, type ManifestEntry } from "./sudact-crawler";
import { parseDocPage, type SudactDoc } from "./sudact-parse";
import { domainForTopics } from "./sudact-topics";

/** Structured sudact page -> RawDecision (title numbers/date/court from the page header, not guessed from the text). */
export function sudactRawDecision(doc: SudactDoc, ref: PracticeRef): RawDecision {
  return assembleDecision(
    doc.text,
    {
      court: doc.court,
      courtCode: doc.courtCode,
      docType: doc.docType,
      decisionDate: doc.decisionDate,
      caseNumber: doc.caseNumber,
      instance: doc.instance,
      region: doc.region,
      url: ref.url,
      relatedCaseNumbers: doc.relatedCaseNumbers,
    },
    {
      externalId: ref.externalId,
      vendor: "sudact",
      url: ref.url,
      extra: {
        category: doc.category,
        sudactTopics: doc.topics.map((t) => t.slug),
        sudactCourtId: doc.courtUrlId,
        title: doc.title,
        ...(doc.sudactDate ? { sudactDate: doc.sudactDate } : {}),
        ...(doc.warnings.length ? { sudactWarnings: doc.warnings } : {}),
      },
    },
  );
}

/**
 * Why an archived decision is not civil practice (undefined = civil or unclear, import it). Decided from the
 * manifest metadata; the text head is read only when sudact's category is not a known one.
 */
export async function excludedReason(dir: string, e: ManifestEntry): Promise<NonCivilReason | undefined> {
  return (await checkCivil(dir, e)).reason;
}

/** excludedReason together with the page, if it had to be parsed. */
async function checkCivil(dir: string, e: ManifestEntry): Promise<{ reason?: NonCivilReason; doc?: SudactDoc }> {
  const byMeta = nonCivilReason(e.meta);
  if (byMeta || categoryIsKnown(e.meta.category)) return { reason: byMeta };
  try {
    const doc = await parseDocPage(await readFile(join(dir, e.file), "utf8"));
    return { reason: nonCivilReason(e.meta, doc.text), doc };
  } catch {
    return {}; // unreadable page: the import reports it
  }
}

export function createSudactArchiveSource(): PracticeSource {
  // The page parsed while listing, for the fetch of that very ref. Only the last one is kept: pages are large.
  let parsed: { ref: PracticeRef; doc: SudactDoc } | undefined;
  return {
    id: "sudact-archive",
    name: "sudact.ru (архив, скачанный сборщиком)",
    async *list(o?: PracticeSourceListOptions): AsyncIterable<PracticeRef> {
      if (!o?.dir) throw new Error('Source "sudact-archive" reads the crawler archive: pass --dir <path> (e.g. data/sudact)');
      const manifest = await readManifest(o.dir);
      let n = 0;
      for (const e of [...manifest.values()].sort((a, b) => a.id.localeCompare(b.id))) {
        if (o.domain && domainForTopics(e.topics) !== o.domain) continue;
        if (o.since && new Date(e.fetchedAt) < o.since) continue;
        if (o.limit !== undefined && n >= o.limit) return;
        const { reason, doc } = await checkCivil(o.dir, e);
        if (reason) continue;
        n++;
        const ref: PracticeRef = { externalId: e.id, url: e.url, path: join(o.dir, e.file) };
        parsed = doc && { ref, doc };
        yield ref;
      }
    },
    async fetch(ref: PracticeRef): Promise<RawDecision> {
      if (!ref.path) throw new Error(`sudact-archive: ref ${ref.externalId} has no path`);
      const known = parsed?.ref === ref ? parsed.doc : undefined;
      parsed = undefined;
      return sudactRawDecision(known ?? (await parseDocPage(await readFile(ref.path, "utf8"))), ref);
    },
  };
}
