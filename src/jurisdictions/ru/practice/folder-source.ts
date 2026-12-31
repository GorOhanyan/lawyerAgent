/**
 * Folder import adapters: "files" (any documents) and the К+/Гарант export folders.
 * Reads local files only — К+/Гарант sites are never scraped.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";
import { parseDocument } from "@/core/ingest/practice/parse";
import { normalizeText } from "@/core/ingest/practice/text";
import type { DocumentFormat } from "@/core/ingest/practice/types";
import type { PracticeRef, PracticeSource, PracticeSourceListOptions, RawDecision } from "@/plugins/registry";
import type { InstanceLevel } from "@/core/types";
import { manifest } from "../manifest";
import { extractDecisionMeta, findCaseNumbers, findDate, instanceFor, matchCourt } from "./document-meta";
import { stripBoilerplate, type VendorProfile } from "./export-format";

const FORMATS: Record<string, DocumentFormat> = {
  ".docx": "docx",
  ".pdf": "pdf",
  ".rtf": "rtf",
  ".html": "html",
  ".htm": "html",
  ".txt": "txt",
};

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && FORMATS[extname(e.name).toLowerCase()]) yield p;
  }
}

export interface Sidecar {
  externalId?: string;
  court?: string;
  courtCode?: string;
  docType?: string;
  decisionDate?: string;
  caseNumber?: string;
  instance?: InstanceLevel;
  region?: string;
  url?: string;
  relatedCaseNumbers?: string[];
  [k: string]: unknown;
}

async function readSidecar(path: string): Promise<Sidecar> {
  try {
    return JSON.parse(await readFile(`${path}.meta.json`, "utf8")) as Sidecar;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Bad sidecar ${basename(path)}.meta.json: ${(err as Error).message}`);
  }
}

export function createFolderSource(opts: { id: string; name: string; profile?: VendorProfile }): PracticeSource {
  const { id, name, profile } = opts;
  return {
    id,
    name,
    async *list(o?: PracticeSourceListOptions): AsyncIterable<PracticeRef> {
      if (!o?.dir) throw new Error(`Source "${id}" imports files from a folder: pass --dir <path>`);
      const root = o.dir;
      let n = 0;
      for await (const path of walk(root)) {
        if (o.since && (await stat(path)).mtime < o.since) continue;
        if (o.limit !== undefined && n >= o.limit) return;
        n++;
        yield { externalId: relative(root, path).split("\\").join("/"), path };
      }
    },
    async fetch(ref: PracticeRef): Promise<RawDecision> {
      if (!ref.path) throw new Error(`Folder source "${id}": ref ${ref.externalId} has no path`);
      const format = FORMATS[extname(ref.path).toLowerCase()];
      if (!format) throw new Error(`Unsupported file type: ${ref.path}`);
      const bytes = new Uint8Array(await readFile(ref.path));
      const text = normalizeText(stripBoilerplate(await parseDocument({ bytes, format }), profile));
      const side = await readSidecar(ref.path);
      return assembleDecision(text, side, { externalId: ref.externalId, vendor: id, extra: { fileName: basename(ref.path) } });
    },
  };
}

/**
 * Builds a RawDecision from cleaned text: header-parsed fields, overridden by sidecar fields.
 * Throws when the case number or date cannot be determined (the run reports it per document).
 */
export function assembleDecision(
  text: string,
  side: Sidecar,
  ctx: { externalId: string; vendor: string; url?: string; extra?: Record<string, unknown> },
): RawDecision {
  const meta = extractDecisionMeta(text);

  const caseNumber = side.caseNumber ?? meta.caseNumber;
  if (side.decisionDate && !findDate(side.decisionDate)) throw new Error(`Bad decisionDate in sidecar: ${side.decisionDate}`);
  const decisionDate = side.decisionDate ? findDate(side.decisionDate) : meta.decisionDate;
  const missing = [!caseNumber && "case number", !decisionDate && "decision date"].filter(Boolean);
  if (missing.length) {
    throw new Error(`Cannot determine ${missing.join(" and ")} from ${ctx.externalId}; add a <file>.meta.json sidecar`);
  }
  if (side.caseNumber && findCaseNumbers(side.caseNumber).length === 0) {
    throw new Error(`Case number "${side.caseNumber}" does not match the ${manifest.code} formats`);
  }

  const warnings: string[] = [];
  const court = side.court ?? meta.court;
  if (!court) warnings.push("court not detected");
  // the code and instance read from the text belong to the court of the text: a given court brings its own
  const level = side.court ? matchCourt(side.court) : undefined;
  const instance = side.instance ?? (side.court ? instanceFor(side.docType ?? meta.docType, level) : meta.instance);
  if (!instance) warnings.push("instance not detected");
  const related = [...new Set([...(side.relatedCaseNumbers ?? []), ...meta.relatedCaseNumbers])];

  return {
    externalId: side.externalId ?? ctx.externalId,
    court: court ?? "Суд не определён",
    courtCode: side.courtCode ?? (side.court ? level?.code : meta.courtCode),
    instance: instance ?? "other",
    docType: side.docType ?? meta.docType,
    decisionDate: decisionDate!,
    caseNumber: caseNumber!,
    region: side.region,
    url: side.url ?? ctx.url,
    text,
    metadata: {
      vendor: ctx.vendor,
      ...ctx.extra,
      ...(related.length ? { relatedCaseNumbers: related } : {}),
      ...(warnings.length ? { parseWarnings: warnings } : {}),
    },
  };
}
