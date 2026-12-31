/** Evidence for the model: numbered passages of decisions [C#] and articles [N#], all requisites from the database. */
import { inArray } from "drizzle-orm";
import { getDb, schema } from "@/core/db";
import { embedQueryOrNull, searchLegislation, searchPassages, type PassageGroup } from "@/core/retrieval";
import type { Embedder, RetrievalDb } from "@/core/retrieval/types";
import { getRegistry, type ProceedingsClassifier } from "@/plugins/registry";
import type { CaseFragment, NormFragment } from "./types";

export const MAX_DECISIONS = 10;
export const PER_DECISION = 2;
export const FRAGMENT_CHARS = 1500;
export const MAX_NORMS = 7;
export const NORM_CHARS = 1400;
/** Cosine distance above which a passage is considered unrelated (unrelated queries: 0.6+, on-topic: 0.2-0.45). */
const maxVectorDist = () => Number(process.env.CHAT_MAX_VECTOR_DIST ?? 0.5);

const stems = (query: string): string[] =>
  [...new Set(query.toLowerCase().match(/[а-яёa-z0-9]{4,}/g) ?? [])].map((w) => w.slice(0, Math.max(4, w.length - 2)));

const termHits = (lowerText: string, terms: string[]): number => terms.filter((t) => lowerText.includes(t)).length;

/** Window of `size` chars of `text` with the densest query-term hits (cut at a space); returns its offset in `text`. */
export function bestWindow(text: string, query: string, size: number): { start: number; text: string } {
  if (text.length <= size) return { start: 0, text };
  const low = text.toLowerCase();
  const terms = stems(query);
  let best = 0;
  let bestScore = -1;
  for (let at = 0; at + size / 2 < text.length; at += 150) {
    const score = termHits(low.slice(at, at + size), terms);
    if (score > bestScore) {
      bestScore = score;
      best = at;
    }
  }
  let start = best;
  if (start > 0) {
    const sp = text.indexOf(" ", start);
    if (sp > 0 && sp - start < 80) start = sp + 1;
  }
  return { start, text: text.slice(start, start + size).trimEnd() };
}

/** Paragraph-level selection of a long article: the lines best matching the query, kept in article order. */
export function pickLines(text: string, query: string, max: number): string {
  if (text.length <= max) return text;
  const terms = stems(query);
  const lines = text.split("\n").filter((l) => l.trim());
  const scored = lines.map((l, i) => ({ l, i, s: termHits(l.toLowerCase(), terms) }));
  const chosen = new Set<number>([0]);
  let size = lines[0]?.length ?? 0;
  for (const x of [...scored].sort((a, b) => b.s - a.s || a.i - b.i)) {
    if (chosen.has(x.i) || x.s === 0) continue;
    if (size + x.l.length > max) continue;
    chosen.add(x.i);
    size += x.l.length + 1;
  }
  return [...chosen].sort((a, b) => a - b).map((i) => lines[i]!).join("\n").slice(0, max);
}

export interface Evidence {
  cases: CaseFragment[];
  norms: NormFragment[];
  /** Decisions that made it into the context. */
  decisions: number;
  /** Full decision texts by id, for the quote check. */
  decisionTexts: Map<string, string>;
  /** Full texts of the shown articles by provision id. */
  normTexts: Map<string, string>;
  /** The search by meaning was unavailable: decisions were found by words only and are less precise. */
  wordsOnly?: boolean;
}

export interface EvidenceDeps {
  db?: RetrievalDb;
  embedder?: Embedder;
  /** Proceeding classifier of the jurisdiction (default: from the plugin manifest); null disables the filter. */
  proceedings?: ProceedingsClassifier | null;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function jurisdictionProceedings(jurisdiction: string): ProceedingsClassifier | null {
  try {
    return getRegistry().jurisdiction(jurisdiction).manifest.proceedings ?? null;
  } catch {
    return null;
  }
}

/** Share of the query terms a passage must contain when there are no vectors to judge its relevance by. */
const MIN_TERM_SHARE = 0.5;

/** Drops decisions without a passage close to the question in the vector space (OR-style FTS alone matches too much). */
export function relevantGroups(groups: PassageGroup[], maxDist = maxVectorDist()): PassageGroup[] {
  return groups.filter((g) => g.passages.some((p) => p.dist !== null && p.dist <= maxDist));
}

/** The same for a search without vectors: keeps decisions with a passage that contains enough of the query terms. */
export function relevantByWords(groups: PassageGroup[], query: string): PassageGroup[] {
  const terms = stems(query);
  return groups.filter((g) => g.passages.some((p) => termHits(p.text.toLowerCase(), terms) >= terms.length * MIN_TERM_SHARE));
}

export async function gatherEvidence(
  searchQuery: string,
  jurisdiction: string,
  domain: string,
  refs: { act: string; article: string }[],
  deps: EvidenceDeps = {},
): Promise<Evidence> {
  const db = (deps.db ?? getDb()) as unknown as RetrievalDb;
  const classifier = deps.proceedings === undefined ? jurisdictionProceedings(jurisdiction) : deps.proceedings;
  const allowed = classifier?.allowed(domain) ?? null;
  const queryVector = embedQueryOrNull(searchQuery, deps.embedder); // one provider call for both searches
  const [found, provisions, vector] = await Promise.all([
    searchPassages(
      searchQuery,
      { jurisdiction, domain },
      { limit: MAX_DECISIONS + 6, perDecision: PER_DECISION, proceedings: allowed ?? undefined },
      { db, queryVector },
    ),
    searchLegislation(searchQuery, jurisdiction, domain, { limit: MAX_NORMS, refs }, { db, queryVector }),
    queryVector,
  ]);
  const wordsOnly = vector === null;
  const candidates = wordsOnly ? relevantByWords(found, searchQuery) : relevantGroups(found);

  const ids = candidates.map((g) => g.decisionId);
  const rows = ids.length
    ? await db
        .select({
          id: schema.decisions.id,
          court: schema.decisions.court,
          caseNumber: schema.decisions.caseNumber,
          date: schema.decisions.decisionDate,
          instance: schema.decisions.instance,
          text: schema.decisions.text,
          metadata: schema.decisions.metadata,
        })
        .from(schema.decisions)
        .where(inArray(schema.decisions.id, ids))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Safety net for rows not marked in the DB yet: judge the proceeding type by the plugin from number, title and header.
  const caseNumbers = new Map<string, string>();
  const groups = candidates
    .filter((g) => {
      const d = byId.get(g.decisionId);
      if (!d) return false;
      const md = d.metadata ?? {};
      const verdict = classifier?.classify({
        caseNumber: d.caseNumber,
        title: str(md.title),
        textHead: d.text.slice(0, 600),
        category: str(md.category),
      });
      caseNumbers.set(d.id, str(md.caseNumberFull) ?? verdict?.caseNumber ?? d.caseNumber);
      return !allowed || !verdict || allowed.includes(verdict.type);
    })
    .slice(0, MAX_DECISIONS);

  const cases: CaseFragment[] = [];
  const decisionTexts = new Map<string, string>();
  for (const g of groups) {
    const d = byId.get(g.decisionId);
    if (!d) continue;
    decisionTexts.set(d.id, d.text);
    for (const p of g.passages) {
      const w = bestWindow(p.text, searchQuery, FRAGMENT_CHARS);
      const start = p.startOffset + w.start;
      cases.push({
        n: cases.length + 1,
        decisionId: d.id,
        court: d.court,
        caseNumber: caseNumbers.get(d.id) ?? d.caseNumber,
        date: String(d.date),
        instance: d.instance,
        start,
        end: start + w.text.length,
        text: w.text,
      });
    }
  }

  const norms: NormFragment[] = [];
  const normTexts = new Map<string, string>();
  for (const h of provisions) {
    normTexts.set(h.provisionId, h.text);
    norms.push({
      n: norms.length + 1,
      provisionId: h.provisionId,
      act: h.act,
      label: h.label,
      heading: h.heading,
      text: pickLines(h.text, searchQuery, NORM_CHARS),
    });
  }
  return { cases, norms, decisions: groups.length, decisionTexts, normTexts, wordsOnly };
}
