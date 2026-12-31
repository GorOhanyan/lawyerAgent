/**
 * Folder-import adapter for К+ / Гарант exports. One file = one edition of one act; several files with the
 * same act number+date (different editions) become successive revisions after ingest.
 */
import { readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { LegislationSource, RawAct, RawProvisionRevision, SyncOptions } from "@/plugins/registry";
import type { ExportFlavor } from "./format-mapping";
import { parseActText } from "./parse-act";
import { SUPPORTED_EXTENSIONS, readExportLines } from "./readers";

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(p)));
    else if ((SUPPORTED_EXTENSIONS as readonly string[]).includes(extname(entry.name).toLowerCase())) out.push(p);
  }
  return out.sort();
}

interface ParsedFile { externalId: string; act: RawAct; revisions: RawProvisionRevision[]; error?: string }

async function loadDir(dir: string, flavor: ExportFlavor): Promise<Map<string, ParsedFile>> {
  const byAct = new Map<string, ParsedFile>();
  for (const file of await listFiles(dir)) {
    const fileName = basename(file);
    try {
      const parsed = parseActText(await readExportLines(file), { flavor, fileName, fallbackId: fileName });
      // Editions of one act come in separate files: merge them under one act.
      const prev = byAct.get(parsed.act.externalId);
      if (prev) prev.revisions.push(...parsed.revisions);
      else byAct.set(parsed.act.externalId, { externalId: parsed.act.externalId, act: { ...parsed.act, metadata: { ...parsed.act.metadata, dir } }, revisions: parsed.revisions });
    } catch (err) {
      // A bad file must not abort the batch: surface it as an act whose fetchRevisions fails (-> stats.errors).
      const externalId = `file:${fileName}`;
      byAct.set(externalId, { externalId, act: { externalId, kind: "other", title: fileName }, revisions: [], error: `${fileName}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return byAct;
}

export function createFilesSource(id: string, name: string, flavor: ExportFlavor): LegislationSource {
  // Parsed once per fetchActs run; fetchRevisions reads from it (re-parsing every file per act would be O(n^2)).
  let cache: { dir: string; acts: Map<string, ParsedFile> } | undefined;
  const load = async (dir: string, fresh: boolean) => {
    if (fresh || cache?.dir !== dir) cache = { dir, acts: await loadDir(dir, flavor) };
    return cache.acts;
  };
  return {
    id,
    name,
    async *fetchActs(opts?: SyncOptions): AsyncIterable<RawAct> {
      if (!opts?.dir) throw new Error(`${id}: --dir <folder with exports> is required`);
      let n = 0;
      for (const f of (await load(opts.dir, true)).values()) {
        if (opts.limit !== undefined && n >= opts.limit) return;
        n++;
        yield f.act;
      }
    },
    async *fetchRevisions(act: RawAct, opts?: SyncOptions): AsyncIterable<RawProvisionRevision> {
      const dir = opts?.dir ?? (act.metadata?.dir as string | undefined);
      if (!dir) throw new Error(`${id}: --dir is required`);
      const f = (await load(dir, false)).get(act.externalId);
      if (!f) throw new Error(`${id}: act ${act.externalId} not found in ${dir}`);
      if (f.error) throw new Error(f.error);
      yield* f.revisions;
    },
  };
}
