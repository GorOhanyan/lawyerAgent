import { z } from "zod";
import { getLlm } from "@/core/llm";
import type { ParsedQuery } from "@/core/types";
import { filterRelevant, saturationMinGain, envNum, type JudgeStats, type RelevanceDeps } from "./relevance";
import { hybridSearch, searchByProvisions, type SearchDeps } from "./search";
import type { Candidate, RelevantCase, SaturationStats, SearchOptions } from "./types";

export type QueryExpander = (q: ParsedQuery) => Promise<string[]>;

const MAX_VARIANTS = 10;

const Variants = z.object({ queries: z.array(z.string().min(3)).min(1).max(12) });

/** 5-10 reformulations: synonyms, legal terms, article numbers, taxonomy tags. */
export async function expandQuery(q: ParsedQuery, deps: { llm?: Awaited<ReturnType<typeof getLlm>> } = {}): Promise<string[]> {
  const llm = deps.llm ?? (await getLlm());
  const res = await llm.generateObject({
    role: "extract",
    purpose: "retrieval.expand",
    jurisdiction: q.filters.jurisdiction,
    domain: q.filters.domain,
    schema: Variants,
    schemaName: "query_variants",
    system:
      "You rewrite a lawyer's question into 5-10 alternative search queries for a court-decision database. " +
      "Vary: synonyms, legal terminology, wording used in judgments, article/norm numbers, and different fact patterns " +
      "of the same issue (including rare positions). Same language as the question. One query per item, no numbering.",
    prompt:
      `Question: ${q.text}\nKey features: ${q.features.join("; ") || "-"}\nTopics: ${q.topics.join(", ") || "-"}\n` +
      `Provisions: ${q.provisions.join("; ") || "-"}`,
  });
  return res.data.queries;
}

export interface SaturationDeps extends SearchDeps, RelevanceDeps {
  expander?: QueryExpander;
  /** Override channels (tests). */
  search?: (query: string, opts: SearchOptions) => Promise<Candidate[]>;
  searchProvisions?: (refs: string[]) => Promise<Candidate[]>;
  filter?: (q: ParsedQuery, candidates: Candidate[]) => Promise<RelevantCase[]>;
  /** Variants searched per round (default 3). */
  variantsPerRound?: number;
  maxRounds?: number;
  minGain?: number;
  searchOptions?: SearchOptions;
  onProgress?: (stage: "search" | "filter") => void | Promise<void>;
}

/**
 * Repeats rounds until a round adds < SATURATION_MIN_GAIN new relevant cases (as a share of all relevant
 * cases so far). Round 1 = the original query + provision search; later rounds = the next reformulations.
 * Stops when: gain < min gain (after >= 2 rounds), reformulations are exhausted, or maxRounds is hit.
 */
export async function searchUntilSaturation(
  q: ParsedQuery,
  deps: SaturationDeps = {},
): Promise<{ cases: RelevantCase[]; stats: SaturationStats }> {
  const log = deps.log ?? ((m: string) => console.info(`[retrieval] ${m}`));
  const minGain = deps.minGain ?? saturationMinGain();
  const perRound = Math.max(1, deps.variantsPerRound ?? 3);
  const maxRounds = deps.maxRounds ?? envNum(process.env.SATURATION_MAX_ROUNDS, 3);
  const search = deps.search ?? ((query, opts) => hybridSearch(query, q.filters, opts, deps));
  const searchProv = deps.searchProvisions ?? ((refs) => searchByProvisions(refs, q.filters, deps.searchOptions, deps));
  const judgeStats: JudgeStats = { judged: 0, fallbacks: 0 };
  const filter = deps.filter ?? ((query, cands) => filterRelevant(query, cands, { ...deps, stats: judgeStats }));
  const searchOpts = deps.searchOptions ?? {};

  let variants: string[] = [];
  try {
    variants = await (deps.expander ?? ((x) => expandQuery(x)))(q);
  } catch (err) {
    log(`query expansion failed, continuing with the original query only: ${String(err)}`);
  }
  const seen = new Set([normalize(q.text)]);
  const pending: string[] = [];
  for (const v of variants) {
    const n = normalize(v);
    if (n && !seen.has(n) && pending.length < MAX_VARIANTS - 1) {
      seen.add(n);
      pending.push(v.trim());
    }
  }
  log(`reformulations (${pending.length}): ${JSON.stringify(pending)}`);

  const offered = new Set<string>();
  const relevant = new Map<string, RelevantCase>();
  const queries: string[] = [];
  const roundGains: number[] = [];
  let rounds = 0;
  let stoppedBy: SaturationStats["stoppedBy"] = "exhausted";

  while (rounds < maxRounds) {
    const batch = rounds === 0 ? [q.text, ...pending.splice(0, Math.max(0, perRound - 1))] : pending.splice(0, perRound);
    if (batch.length === 0) break;
    rounds++;
    queries.push(...batch);
    await deps.onProgress?.("search");

    const found = new Map<string, Candidate>();
    const merge = (cands: Candidate[]) => {
      for (const c of cands) {
        const cur = found.get(c.decisionId);
        if (!cur) found.set(c.decisionId, { ...c, via: [...c.via] });
        else {
          cur.score = Math.max(cur.score, c.score);
          for (const v of c.via) if (!cur.via.includes(v)) cur.via.push(v);
        }
      }
    };
    const results = await Promise.all(
      batch.map(async (b) => (await search(b, searchOpts)).map((c) => ({ ...c, via: c.via.map((v) => `${v}@${b}`) }))),
    );
    results.forEach(merge);
    if (rounds === 1 && q.provisions.length) merge(await searchProv(q.provisions));

    const fresh = [...found.values()].filter((c) => !offered.has(c.decisionId));
    fresh.forEach((c) => offered.add(c.decisionId));
    if (fresh.length) await deps.onProgress?.("filter");
    const kept = fresh.length ? await filter(q, fresh) : [];
    let added = 0;
    for (const r of kept) {
      if (!relevant.has(r.decisionId)) {
        relevant.set(r.decisionId, r);
        added++;
      }
    }
    const gain = relevant.size === 0 ? 0 : added / relevant.size;
    roundGains.push(gain);
    log(`round ${rounds}: queries=${JSON.stringify(batch)} candidates=${found.size} new=${fresh.length} newRelevant=${added} total=${relevant.size} gain=${gain.toFixed(3)}`);
    if (rounds >= 2 && gain < minGain) {
      stoppedBy = "saturated";
      break;
    }
    if (rounds >= maxRounds) stoppedBy = "max_rounds";
  }

  const cases = [...relevant.values()].sort((a, b) => b.p - a.p || b.score - a.score);
  return {
    cases,
    stats: {
      rounds,
      // the default filter judges only the best candidates of a round; a custom one is given all of them
      checked: deps.filter ? offered.size : judgeStats.judged,
      relevant: cases.length,
      lastRoundGain: roundGains.at(-1) ?? 0,
      queries,
      roundGains,
      ...(deps.filter ? {} : { judged: judgeStats.judged, judgeFallbacks: judgeStats.fallbacks }),
      stoppedBy,
    },
  };
}

const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Ranked decision ids, best first: the shape eval's RetrievalStage.retrieve() returns. */
export function rankedCaseIds(cases: RelevantCase[], k?: number): string[] {
  const ids = [...cases].sort((a, b) => b.p - a.p || b.score - a.score).map((c) => c.decisionId);
  return k === undefined ? ids : ids.slice(0, k);
}
