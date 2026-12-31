/** Links the norms a decision applies to provisions in force on the decision date. */
import { and, eq, isNull, or } from "drizzle-orm";
import { acts } from "@/core/db/schema";
import { resolveProvision, type LegislationDb } from "@/core/ingest/legislation";
import type { CardProvisionRef } from "@/core/types";
import { getRegistry, type ActRef, type PluginRegistry, type ProvisionRefFormat } from "@/plugins/registry";
import { locateQuote } from "./quotes";
import type { RawProvision } from "./schema";

export interface ActRow {
  id: string;
  externalId: string;
  title: string;
  shortTitle: string | null;
  number: string | null;
  adoptedAt?: string | null;
}

export interface ResolvedProvision {
  ref: CardProvisionRef;
  changedSince: boolean | null;
}

/** Form in which names of acts are compared. */
export const normalizeActName = (s: string) =>
  s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»"“”„]/g, "")
    .replace(/№|n(?=\s*\d)|n\s/g, " ") // "N 51-ФЗ", "N51-ФЗ", "№51-ФЗ"
    .replace(/\s+/g, " ")
    .trim();

/** Is `part` in `text` as whole words / a whole number? "51-фз" is not a part of "151-фз". */
function includesWhole(text: string, part: string): boolean {
  if (!part) return false;
  const inWord = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}-]/u.test(ch);
  for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + 1)) {
    if (!inWord(text[i - 1]) && !inWord(text[i + part.length])) return true;
  }
  return false;
}

/** A fragment names a title only if it covers most of it: "закон" or "жилищного кодекса" occur in many titles. */
const coversMost = (title: string, fragment: string) => fragment.length >= (title.length * 2) / 3;

/**
 * Best act for a reference as written in a decision; null if nothing matches for certain (a missing link is
 * better than a link to another law). Exact name or number > number inside the reference > whole title inside
 * the reference > a large part of a title. Among equals the longest matched name wins.
 */
export function findAct(candidates: ActRow[], hint: string | null): ActRow | null {
  return bestMatch(candidates, hint)?.act ?? null;
}

/** findAct() with the length of the name that matched. */
function bestMatch(candidates: ActRow[], hint: string | null): { act: ActRow; length: number } | null {
  const h = hint ? normalizeActName(hint) : "";
  if (!h) return null;
  let best: { act: ActRow; score: number; length: number } | null = null;
  for (const act of candidates) {
    const short = act.shortTitle ? normalizeActName(act.shortTitle) : "";
    const number = act.number ? normalizeActName(act.number) : "";
    const title = normalizeActName(act.title);
    let match = { score: 0, length: 0 };
    if (h === short || h === number || h === normalizeActName(act.externalId)) match = { score: 4, length: h.length };
    else if (includesWhole(h, number)) match = { score: 3, length: number.length };
    else if (h.length >= 4 && includesWhole(h, short)) match = { score: 2, length: short.length };
    else if (title.includes(" ") && includesWhole(h, title)) match = { score: 2, length: title.length };
    else if (h.length >= 4 && includesWhole(short, h) && coversMost(short, h)) match = { score: 1, length: h.length };
    else if (h.length >= 6 && includesWhole(title, h) && (title.startsWith(h) || coversMost(title, h))) match = { score: 1, length: h.length };
    if (match.score > (best?.score ?? 0) || (best && match.score === best.score && match.length > best.length)) best = { act, ...match };
  }
  return best;
}

/** True if the act has the exact number, short or full name of the reference. */
export function isNamed(act: ActRow, ref: ActRef, format?: ProvisionRefFormat): boolean {
  const name = normalizeActName(ref.name);
  const same = [act.shortTitle, act.number, act.externalId, act.title].some((n) => n && normalizeActName(n) === name);
  // "КоАП РФ": a code stored without a short title is known to the parser by its title or number
  if (!same && format?.nameOfAct?.(act) !== ref.name) return false;
  return !ref.year || !act.adoptedAt || act.adoptedAt.startsWith(String(ref.year));
}

/** Acts that a name read by the jurisdiction's parser stands for. An exact name is never replaced by a similar one. */
export function actsNamed(candidates: ActRow[], ref: ActRef, format?: ProvisionRefFormat): ActRow[] {
  if (ref.exact) return candidates.filter((a) => isNamed(a, ref, format));
  const act = findAct(candidates, ref.name);
  return act ? [act] : [];
}

/** Parser of written references of a jurisdiction; undefined if there is none: acts are then matched by name only. */
export function refFormatOf(jurisdiction: string, registry: PluginRegistry = getRegistry()): ProvisionRefFormat | undefined {
  try {
    return registry.jurisdiction(jurisdiction).manifest.provisionRef;
  } catch {
    return undefined; // no plugin
  }
}

/**
 * The act that a decision or a question names, in any wording the parser knows ("Жилищного кодекса РФ");
 * null if that is not certain or the act is not stored.
 */
export function selectAct(candidates: ActRow[], hint: string | null, format?: ProvisionRefFormat): ActRow | null {
  if (!hint) return null;
  if (!format) return findAct(candidates, hint);
  const ref = format.parse(hint).act;
  if (!ref) {
    // No single act was read (two acts, an act of a court, a law about another law): a name that is only a small
    // part of the text ("... о введении в действие ЖК РФ") is not the act meant.
    const match = bestMatch(candidates, hint);
    return match && match.length >= (normalizeActName(hint).length * 2) / 3 ? match.act : null;
  }
  const named = actsNamed(candidates, ref, format);
  if (ref.exact) return named.length === 1 ? named[0]! : null;
  return named[0] ?? findAct(candidates, hint);
}

const bare = (s: string | null) =>
  s ? s.trim().replace(/^((подпункт|пункт|част|стат)\p{L}*|подп\.?|пп\.?|ст\.?|ч\.?|п\.?)\s*/iu, "").trim() || null : null;

/** Stored paths ("art:26/part:1/item:32") a reference may mean, and the paths of the units that contain it. */
export function referencePaths(ref: Pick<RawProvision, "article" | "part" | "item">): { exact: string[]; containing: string[] } {
  const article = bare(ref.article);
  if (!article) return { exact: [], containing: [] };
  const art = `art:${article}`;
  const part = bare(ref.part);
  const item = bare(ref.item);
  if (part && item) {
    // The first part of an article is often not numbered in the text: its items are stored right under the article.
    const exact = [`${art}/part:${part}/item:${item}`, ...(part === "1" ? [`${art}/item:${item}`] : [])];
    return { exact, containing: [`${art}/part:${part}`, art] };
  }
  // Courts call both "1)" and "1." a "пункт"; the former is stored as an item, the latter as a part.
  if (item) return { exact: [`${art}/item:${item}`, `${art}/part:${item}`], containing: [art] };
  if (part) return { exact: [`${art}/part:${part}`], containing: [art] };
  return { exact: [art], containing: [] };
}

/** Provision paths to look up, most precise first, then the containing units. */
export function pathCandidates(ref: Pick<RawProvision, "article" | "part" | "item">): string[] {
  const { exact, containing } = referencePaths(ref);
  return [...exact, ...containing];
}

export async function loadActs(db: LegislationDb, jurisdiction: string, domain: string): Promise<ActRow[]> {
  return db
    .select({
      id: acts.id,
      externalId: acts.externalId,
      title: acts.title,
      shortTitle: acts.shortTitle,
      number: acts.number,
      adoptedAt: acts.adoptedAt,
    })
    .from(acts)
    .where(and(eq(acts.jurisdiction, jurisdiction), or(isNull(acts.domain), eq(acts.domain, domain))));
}

/** Resolves every referenced norm; unresolved ones are kept with provision_id = null (nothing is invented). */
export async function resolveProvisions(args: {
  db: LegislationDb;
  jurisdiction: string;
  domain: string;
  /** decisions.decision_date: the wording in force on this date is chosen. */
  date: string;
  text: string;
  refs: RawProvision[];
  warnings: string[];
  registry?: PluginRegistry;
}): Promise<ResolvedProvision[]> {
  const { db, jurisdiction, domain, date, text, refs, warnings } = args;
  const candidates = refs.length ? await loadActs(db, jurisdiction, domain) : [];
  const format = refFormatOf(jurisdiction, args.registry);
  const out: ResolvedProvision[] = [];
  for (const r of refs) {
    const ref: CardProvisionRef = { raw_ref: r.raw_ref, provision_id: null };
    if (r.quote) {
      const q = locateQuote(text, r.quote);
      if (q) Object.assign(ref, { quote: q.quote, start_offset: q.start, end_offset: q.end });
      else warnings.push(`provision "${r.raw_ref}": quote not found in decision text, quote dropped`);
    }
    let changedSince: boolean | null = null;
    const act = selectAct(candidates, r.act, format);
    if (act) {
      const { containing } = referencePaths(r);
      for (const path of pathCandidates(r)) {
        const hit = await resolveProvision({ jurisdiction, actId: act.id, path, date }, { db });
        if (!hit) continue;
        ref.provision_id = hit.provisionId;
        changedSince = hit.changedSince;
        if (containing.includes(path)) warnings.push(`provision "${r.raw_ref}": exact path not in the database, linked to the containing "${path}"`);
        break;
      }
    }
    if (!ref.provision_id) warnings.push(`provision "${r.raw_ref}": not resolved to a stored norm on ${date}`);
    out.push({ ref, changedSince });
  }
  return out;
}
