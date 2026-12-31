/**
 * Plain-text lines of an exported act -> RawAct + provision revisions (article / part / item rows).
 * Format knowledge lives in format-mapping.ts.
 */
import { createHash } from "node:crypto";
import type { RawAct, RawProvisionRevision } from "@/plugins/registry";
import {
  ACT_NUMBER_RE, ARTICLE_RE, DIVISION_RE, EDITION_DATE_PATTERNS, EDITORIAL_NOTE_RE, FILENAME_EDITION_RE,
  ITEM_RE, KIND_RULES, NOISE_LINE_PATTERNS, PART_RE, SAVE_DATE_RE, SHORT_TITLES, articleLabel, articlePath,
  itemLabel, itemPath, parseAdoptionDate, partLabel, partPath, pointLabel, pointPath, ruDateToIso,
  type ExportFlavor,
} from "./format-mapping";

export interface ParsedAct {
  act: RawAct;
  /** ISO date this edition's text is valid from. */
  editionDate: string;
  revisions: RawProvisionRevision[];
}

export interface ParseOptions {
  flavor?: ExportFlavor;
  /** Used for filename-based edition date and revisionRef. */
  fileName?: string;
  /** Fallback ref used when the document has no recognisable number. */
  fallbackId?: string;
}

function stripNotes(line: string): string {
  let out = line;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(EDITORIAL_NOTE_RE, "");
  }
  return out.trim();
}

interface Item { num: string; lines: string[] }
interface Part { num: string; lines: string[]; items: Item[] }
interface Article { num: string; heading: string; lead: string[]; parts: Part[]; items: Item[] }

export function parseActText(rawLines: string[], opts: ParseOptions = {}): ParsedAct {
  const flavor = opts.flavor ?? "generic";
  const noise = NOISE_LINE_PATTERNS[flavor];
  const lines: string[] = [];
  let saveDate: string | undefined;
  for (const raw of rawLines) {
    const line = raw.replace(/[   ]/g, " ").replace(/[ \t]+/g, " ").trim();
    if (!line) continue;
    const sd = SAVE_DATE_RE.exec(line);
    if (sd) saveDate = ruDateToIso(sd[1]!);
    if (noise.some((re) => re.test(line))) continue;
    lines.push(line);
  }

  const firstBody = lines.findIndex((l) => ARTICLE_RE.test(l));
  const hasArticles = firstBody >= 0;
  // Without articles (plenum resolutions) the header is everything before the first numbered point.
  const bodyStart = hasArticles ? firstBody : Math.max(0, lines.findIndex((l) => PART_RE.test(l)));
  const header = lines.slice(0, bodyStart < 0 ? lines.length : bodyStart);
  const headerText = header.join(" ");

  const adoptedAt = parseAdoptionDate(headerText);
  const number = ACT_NUMBER_RE.exec(headerText)?.[1]?.replace(/[.,;]+$/, "");
  const quoted = /[«"]([^»"]{3,})[»"]/.exec(headerText)?.[1];
  const firstLine = header[0] ?? "";
  const title = (quoted ?? header.find((l) => !/^(?:от|N|№)(?![\p{L}])/iu.test(l)) ?? firstLine ?? opts.fallbackId ?? "Без названия").trim();
  const kind = KIND_RULES.find((r) => r.re.test(firstLine))?.kind ?? "other";
  const shortTitle = SHORT_TITLES.find((s) => s.re.test(title) || s.re.test(firstLine))?.short;

  const fileDate = opts.fileName ? FILENAME_EDITION_RE.exec(opts.fileName)?.[1] : undefined;
  let headerEdition: string | undefined;
  for (const re of EDITION_DATE_PATTERNS) {
    const m = re.exec(headerText);
    if (m) { headerEdition = ruDateToIso(m[1]!); break; }
  }
  const editionDate = fileDate ?? headerEdition ?? adoptedAt ?? saveDate;
  if (!editionDate) throw new Error("cannot determine edition date (no «ред. от», adoption date or @YYYY-MM-DD in file name)");

  const idBase = number && adoptedAt ? `${number}@${adoptedAt}` : number ?? (title ? `t:${createHash("sha1").update(title).digest("hex").slice(0, 12)}` : opts.fallbackId);
  if (!idBase) throw new Error("cannot derive a stable act id");
  const act: RawAct = {
    externalId: idBase,
    kind,
    title,
    shortTitle,
    number,
    adoptedAt,
    metadata: { flavor, editionDate, ...(opts.fileName ? { file: opts.fileName } : {}) },
  };

  const revisionRef = opts.fileName ?? `edition:${editionDate}`;
  const body = lines.slice(bodyStart < 0 ? lines.length : bodyStart);
  const revisions = hasArticles ? articleRevisions(body, editionDate, revisionRef) : pointRevisions(body, editionDate, revisionRef);
  return { act, editionDate, revisions };
}

export function articleRevisions(body: string[], validFrom: string, revisionRef: string): RawProvisionRevision[] {
  const articles: Article[] = [];
  let art: Article | undefined;
  let part: Part | undefined;
  let item: Item | undefined;
  for (const l of body) {
    const am = ARTICLE_RE.exec(l);
    if (am) {
      art = { num: am[1]!.replace(/[\u2010\u2011]/g, "-"), heading: stripNotes(am[2] ?? ""), lead: [], parts: [], items: [] };
      articles.push(art);
      part = undefined;
      item = undefined;
      continue;
    }
    if (!art) continue;
    if (DIVISION_RE.test(l) && !PART_RE.test(l) && !ITEM_RE.test(l)) {
      art = undefined; // a chapter/section line ends the current article
      continue;
    }
    const line = stripNotes(l);
    if (!line) continue;
    const pm = PART_RE.exec(line);
    const im = ITEM_RE.exec(line);
    if (pm) {
      part = { num: pm[1]!, lines: [pm[2]!], items: [] };
      art.parts.push(part);
      item = undefined;
    } else if (im) {
      item = { num: im[1]!, lines: [im[2]!] };
      (part?.items ?? art.items).push(item);
    } else if (item) item.lines.push(line);
    else if (part) part.lines.push(line);
    else art.lead.push(line);
  }

  const out: RawProvisionRevision[] = [];
  const rev = (path: string, label: string, text: string, heading?: string): RawProvisionRevision =>
    ({ path, label, heading: heading || undefined, text, validFrom, revisionRef });
  for (const a of articles) {
    const itemText = (it: Item) => `${it.num}) ${it.lines.join("\n")}`;
    const partText = (p: Part) => [`${p.num}. ${p.lines.join("\n")}`, ...p.items.map(itemText)].join("\n");
    const full = [...a.lead, ...a.parts.map(partText), ...a.items.map(itemText)].join("\n");
    out.push(rev(articlePath(a.num), articleLabel(a.num), full || a.heading, a.heading));
    for (const p of a.parts) {
      out.push(rev(partPath(a.num, p.num), partLabel(a.num, p.num), partText(p)));
      for (const it of p.items) out.push(rev(itemPath(a.num, p.num, it.num), itemLabel(a.num, p.num, it.num), it.lines.join("\n")));
    }
    for (const it of a.items) out.push(rev(itemPath(a.num, null, it.num), itemLabel(a.num, null, it.num), it.lines.join("\n")));
  }
  return out;
}

/** Plenum resolutions etc.: "1. text" points, sub-lines ("1) ...", "а) ...") stay inside the point. */
function pointRevisions(body: string[], validFrom: string, revisionRef: string): RawProvisionRevision[] {
  const points: { num: string; lines: string[] }[] = [];
  for (const l of body) {
    const line = stripNotes(l);
    if (!line) continue;
    const pm = PART_RE.exec(line);
    if (pm) points.push({ num: pm[1]!, lines: [pm[2]!] });
    else points.at(-1)?.lines.push(line);
  }
  return points.map((p) => ({ path: pointPath(p.num), label: pointLabel(p.num), text: p.lines.join("\n"), validFrom, revisionRef }));
}
