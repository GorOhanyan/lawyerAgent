/**
 * Re-links the norms of stored cards from what is stored: the reference as written (raw_ref) and the decision date.
 * Needed after the matching rules or the stored legislation have changed. No network, no LLM.
 *
 * A link is changed only if the reference has a single reading. A link to an act or an article other than the one
 * written in the reference is removed if the right norm is not in the database: no link is better than a wrong one.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "@/core/db";
import type { LegislationDb } from "@/core/ingest/legislation";
import type { CardProvisionRef } from "@/core/types";
import { getRegistry, type ParsedProvisionRef, type PluginRegistry, type ProvisionRefFormat } from "@/plugins/registry";
import { actsNamed, isNamed, referencePaths, type ActRow } from "./provisions";

const { acts, cardProvisions, caseCards, decisions, provisions } = schema;

/** Cards written in one transaction. */
const BATCH_CARDS = 500;

/**
 * linked: an empty link was filled; act / unit: moved to another act / to another article, part or item of the same act;
 * edition: same norm, but the wording in force on the decision date; removed: the link was wrong and the right norm is not stored.
 */
export type LinkChangeKind = "linked" | "act" | "unit" | "edition" | "removed";

/** Why a reference could not be checked or resolved; its link stays as it was. */
export type UnresolvedReason =
  | "act unclear"
  | "act not in the database"
  | "article, part or item unclear"
  | "norm not in the database on the decision date";

export interface LinkChange {
  cardId: string;
  rawRef: string;
  /** Decision date. */
  date: string;
  kind: LinkChangeKind;
  /** "ГК РФ art:9 (2022-03-01)": act, path, start of the edition. */
  from: string | null;
  to: string | null;
}

export interface RelinkReport {
  /** Rows of card_provisions. */
  links: number;
  /** Links that agree with their reference and were left alone. */
  confirmed: number;
  changes: LinkChange[];
  /** Links whose norm is the same, but the "changed since" flag was wrong. */
  changedSince: number;
  /** References that could not be resolved, by reason: how many of them have a link and how many have none. */
  untouched: Partial<Record<UnresolvedReason, { linked: number; empty: number }>>;
  /** Cards with a changed link or a changed copy of the links in case_cards.data. */
  cardsUpdated: number;
}

interface Revision {
  id: string;
  actId: string;
  path: string;
  validFrom: string;
  validTo: string | null;
}

/** The stored legislation without the texts. */
class ProvisionIndex {
  private readonly byId = new Map<string, Revision>();
  private readonly byPath = new Map<string, Revision[]>();

  constructor(revisions: Revision[]) {
    for (const r of revisions) {
      this.byId.set(r.id, r);
      const key = `${r.actId}|${r.path}`;
      const list = this.byPath.get(key);
      if (list) list.push(r);
      else this.byPath.set(key, [r]);
    }
  }

  get(id: string): Revision | undefined {
    return this.byId.get(id);
  }

  inForce(actId: string, path: string, date: string): Revision | undefined {
    return this.byPath.get(`${actId}|${path}`)?.find((r) => r.validFrom <= date && (r.validTo === null || r.validTo > date));
  }

  changedSince(r: Revision, date: string): boolean {
    return this.byPath.get(`${r.actId}|${r.path}`)!.some((x) => x.validFrom > date);
  }
}

interface Verdict {
  target: Revision | null;
  kind?: LinkChangeKind;
  reason?: UnresolvedReason;
}

function judge(args: {
  format: ProvisionRefFormat;
  parsed: ParsedProvisionRef;
  current: Revision | undefined;
  /** Act of the current link. */
  currentAct: ActRow | undefined;
  /** Acts of the card's domain. */
  candidates: ActRow[];
  date: string;
  index: ProvisionIndex;
}): Verdict {
  const { format, current, currentAct, candidates, date, index } = args;
  const { act: ref, unit } = args.parsed;
  /** The current norm in the edition of the decision date; the link itself if no edition of that date is stored. */
  const keep = (reason?: UnresolvedReason): Verdict => {
    if (!current) return { target: null, reason };
    const target = index.inForce(current.actId, current.path, date) ?? current;
    return { target, reason, ...(target.id !== current.id ? { kind: "edition" as const } : {}) };
  };

  if (!ref) return keep("act unclear");
  const wrongAct = currentAct !== undefined && ref.exact && !isNamed(currentAct, ref, format);
  const removeIfWrong = (reason: UnresolvedReason): Verdict => (wrongAct ? { target: null, kind: "removed", reason } : keep(reason));

  const named = actsNamed(candidates, ref, format);
  if (named.length === 0) return removeIfWrong("act not in the database");
  if (named.length > 1) return removeIfWrong("act unclear");
  if (!unit) return removeIfWrong("article, part or item unclear");

  const act = named[0]!;
  const sameAct = current?.actId === act.id;
  const { exact, containing } = referencePaths(unit);
  const stored = exact.filter((path) => index.inForce(act.id, path, date));
  // the link may be more precise than the reference: "ст. 333" linked to part 1 of the article
  if (sameAct && stored.some((p) => current!.path === p || current!.path.startsWith(`${p}/`))) return keep();
  if (stored.length > 1) return removeIfWrong("article, part or item unclear"); // the article has both "2." and "2)"

  const path = stored[0] ?? containing.find((p) => index.inForce(act.id, p, date));
  if (!path) {
    const wrongArticle = sameAct && current!.path.split("/")[0] !== `art:${unit.article}`;
    const reason = "norm not in the database on the decision date";
    return wrongArticle ? { target: null, kind: "removed", reason } : removeIfWrong(reason);
  }
  if (sameAct && current!.path === path) return keep();
  return { target: index.inForce(act.id, path, date)!, kind: !current ? "linked" : sameAct ? "unit" : "act" };
}

/** Idempotent: only rows that differ are written, in transactions of BATCH_CARDS cards. With `dry` nothing is written. */
export async function relinkProvisions(
  args: { jurisdiction: string; dry?: boolean },
  deps: { db?: LegislationDb; registry?: PluginRegistry } = {},
): Promise<RelinkReport> {
  const db = deps.db ?? (getDb() as unknown as LegislationDb);
  const { jurisdiction } = args;
  const format = (deps.registry ?? getRegistry()).jurisdiction(jurisdiction).manifest.provisionRef;
  if (!format) throw new Error(`Jurisdiction "${jurisdiction}" has no parser of references to norms (manifest.provisionRef)`);

  const actRows = await db
    .select({
      id: acts.id,
      externalId: acts.externalId,
      title: acts.title,
      shortTitle: acts.shortTitle,
      number: acts.number,
      adoptedAt: acts.adoptedAt,
      domain: acts.domain,
    })
    .from(acts)
    .where(eq(acts.jurisdiction, jurisdiction));
  const actById = new Map<string, ActRow>(actRows.map((a) => [a.id, a]));
  const index = new ProvisionIndex(
    await db
      .select({ id: provisions.id, actId: provisions.actId, path: provisions.path, validFrom: provisions.validFrom, validTo: provisions.validTo })
      .from(provisions)
      .where(eq(provisions.jurisdiction, jurisdiction)),
  );
  const cards = await db
    .select({ id: caseCards.id, domain: caseCards.domain, date: decisions.decisionDate, copy: sql<unknown>`${caseCards.data}->'provisions'` })
    .from(caseCards)
    .innerJoin(decisions, eq(decisions.id, caseCards.decisionId))
    .where(eq(caseCards.jurisdiction, jurisdiction))
    .orderBy(caseCards.id);
  const links = await db
    .select({
      id: cardProvisions.id,
      cardId: cardProvisions.cardId,
      rawRef: cardProvisions.rawRef,
      provisionId: cardProvisions.provisionId,
      changedSince: cardProvisions.changedSince,
    })
    .from(cardProvisions)
    .where(eq(cardProvisions.jurisdiction, jurisdiction))
    .orderBy(cardProvisions.id);
  const linksOf = new Map<string, typeof links>();
  for (const link of links) linksOf.set(link.cardId, [...(linksOf.get(link.cardId) ?? []), link]);

  const report: RelinkReport = { links: 0, confirmed: 0, changes: [], changedSince: 0, untouched: {}, cardsUpdated: 0 };
  const describe = (r: Revision | null | undefined) => {
    if (!r) return null;
    const act = actById.get(r.actId)!;
    return `${act.shortTitle ?? act.number ?? act.title} ${r.path} (${r.validFrom})`;
  };

  for (let i = 0; i < cards.length; i += BATCH_CARDS) {
    const writes: ((tx: Pick<LegislationDb, "update">) => Promise<unknown>)[] = [];
    for (const card of cards.slice(i, i + BATCH_CARDS)) {
      const candidates = actRows.filter((a) => a.domain === null || a.domain === card.domain);
      const judgeRef = (rawRef: string, provisionId: string | null | undefined) => {
        const current = provisionId ? index.get(provisionId) : undefined;
        const currentAct = current && actById.get(current.actId);
        return judge({ format, parsed: format.parse(rawRef), current, currentAct, candidates, date: card.date, index });
      };
      const before = writes.length;

      for (const link of linksOf.get(card.id) ?? []) {
        const { target, kind, reason } = judgeRef(link.rawRef, link.provisionId);
        const provisionId = target?.id ?? null;
        const changedSince = target ? index.changedSince(target, card.date) : null;
        report.links++;
        if (kind) {
          const from = describe(link.provisionId ? index.get(link.provisionId) : null);
          report.changes.push({ cardId: card.id, rawRef: link.rawRef, date: card.date, kind, from, to: describe(target) });
        } else if (changedSince !== link.changedSince) report.changedSince++;
        if (reason && kind !== "removed") {
          const count = (report.untouched[reason] ??= { linked: 0, empty: 0 });
          count[link.provisionId ? "linked" : "empty"]++;
        } else if (!kind) report.confirmed++;
        if (provisionId === link.provisionId && changedSince === link.changedSince) continue;
        // compare with the value read before: a card extracted again in the meantime has fresh links
        const unchanged = sql`${cardProvisions.provisionId} is not distinct from ${link.provisionId}::uuid`;
        writes.push((tx) =>
          tx.update(cardProvisions).set({ provisionId, changedSince }).where(and(eq(cardProvisions.id, link.id), unchanged)),
        );
      }

      if (Array.isArray(card.copy)) {
        const copy = card.copy as CardProvisionRef[];
        const updated = copy.map((p) => {
          const provision_id = judgeRef(p.raw_ref, p.provision_id).target?.id ?? null;
          return provision_id === (p.provision_id ?? null) ? p : { ...p, provision_id };
        });
        if (updated.some((p, n) => p !== copy[n])) {
          const data = sql`jsonb_set(${caseCards.data}, '{provisions}', ${JSON.stringify(updated)}::jsonb)`;
          const unchanged = sql`${caseCards.data}->'provisions' = ${JSON.stringify(copy)}::jsonb`;
          writes.push((tx) => tx.update(caseCards).set({ data }).where(and(eq(caseCards.id, card.id), unchanged)));
        }
      }
      if (writes.length > before) report.cardsUpdated++;
    }
    if (!args.dry && writes.length) {
      await db.transaction(async (tx) => {
        for (const write of writes) await write(tx);
      });
    }
  }
  return report;
}
