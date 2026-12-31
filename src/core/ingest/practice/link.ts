/** Links the instances of one dispute through decisions.case_group_id ("one case - one vote"). */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { schema } from "@/core/db";
import { computeFinalOutcome, INSTANCE_RANK, type ExtractDb } from "@/core/extract";
import type { InstanceLevel } from "@/core/types";
import type { CaseNumberFormat } from "@/plugins/registry";
import { depDb, depRegistry, type AnyDb, type IngestDeps } from "./store";

const { decisions } = schema;

/** Moved decisions per update: 2 bind parameters each. */
const MOVE_BATCH = 1000;

/** What linking needs to know about a decision. Numbers are normalized. */
export interface LinkRow {
  id: string;
  number: string | null;
  /** First-instance and other numbers the decision itself declares (metadata.relatedCaseNumbers), without its own. */
  related: string[];
  date: string;
  instance: InstanceLevel;
  court: string;
  /** Current case_group_id. */
  group: string | null;
  /** Opening text of a higher act or of a decision that declares related numbers: the court under review is named there. */
  opening?: string | null;
}

/** Characters of that opening text. */
export const OPENING_CHARS = 4000;

/** Longest plausible span between two decisions of one dispute (instances, remands). */
const MAX_GAP_DAYS = 1100;
const DAY = 86_400_000;

type Act = Pick<LinkRow, "date" | "instance" | "court">;

function withinWindow(a: Act, b: Act): boolean {
  const gap = Math.abs(Date.parse(a.date) - Date.parse(b.date)) / DAY;
  return Number.isFinite(gap) && gap <= MAX_GAP_DAYS;
}

const courtKey = (court: string) => court.toLowerCase().replace(/\s+/g, " ").trim();
const level = (a: Act) => INSTANCE_RANK[a.instance];

/** Acts of one level (or of an unknown one) with the same number belong together only if one court issued them. */
const sameCourtDispute = (a: Act, b: Act) =>
  (level(a) === level(b) || level(a) === 0 || level(b) === 0) && courtKey(a.court) === courtKey(b.court) && withinWindow(a, b);

/** Can `higher` be a review of `lower`? A higher instance cannot precede the lower one. */
const canReview = (higher: Act, lower: Act) =>
  level(lower) > 0 && level(lower) < level(higher) && lower.date <= higher.date && withinWindow(higher, lower);

const plain = (s: string) => s.toLowerCase().replace(/ё/g, "е");

/**
 * Does the text name this court, in any grammatical case? Words are compared without their endings; an abbreviation
 * ("г.") may be written in any way or left out.
 */
export function namesCourt(text: string, court: string): boolean {
  const words = plain(court).match(/[\p{L}\p{N}]+\.?/gu);
  if (!words) return false;
  const pattern = words
    .map((w) => (w.endsWith(".") ? "(?:\\p{L}+\\.?[^\\p{L}\\p{N}]*)?" : `${w.length > 4 ? w.slice(0, -2) : w}\\p{L}*[^\\p{L}\\p{N}]*`))
    .join("");
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}`, "u").test(plain(text));
}

/**
 * May a decision be joined to the one whose number it prints or declares? A number alone is not unique, so another
 * court's decision is joined only by a higher act that names that court as the one it reviews.
 */
const backed = (declarer: LinkRow, holder: LinkRow) =>
  courtKey(declarer.court) === courtKey(holder.court) ||
  (canReview(declarer, holder) && namesCourt(declarer.opening ?? "", holder.court));

function groupBy<K, T>(items: Iterable<T>, key: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

/**
 * Splits decisions into disputes. Conservative: a case number alone is not unique (every court numbers from 1 each
 * year), so when in doubt decisions are NOT merged. The links are:
 *  1. equal numbers, one level: the same court, at most MAX_GAP_DAYS apart;
 *  2. equal numbers, different levels: a higher act joins the nearest lower instance it can review, of its own court or
 *     of a court it names (see namesCourt). If several courts fit, on either side, nobody knows which one is right and
 *     nothing is linked; numbers that are unique in the country (CaseNumberFormat.uniqueAcrossCourts) need no name and
 *     have no such doubt;
 *  3. a declared related number: the dispute holding that number, unless several disputes do. Another court's decision
 *     is joined on the same terms as in step 2.
 * The result depends only on the set of decisions, not on their order.
 */
export function planGroups(rows: LinkRow[], format: Pick<CaseNumberFormat, "uniqueAcrossCourts">): LinkRow[][] {
  const parent = new Map(rows.map((r) => [r, r]));
  const find = (r: LinkRow): LinkRow => {
    let root = r;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(r, root);
    return root;
  };
  const union = (a: LinkRow, b: LinkRow) => parent.set(find(a), find(b));

  const holders = groupBy(rows.filter((r) => r.number), (r) => r.number!);
  for (const [number, acts] of holders) {
    acts.forEach((a, i) => acts.slice(i + 1).forEach((b) => sameCourtDispute(a, b) && union(a, b)));
    linkLevels([...groupBy(acts, find).values()], format.uniqueAcrossCourts?.(number) ?? false, union);
  }

  // Ambiguity is judged on the disputes known so far, before any related number has merged them.
  const known = new Map(rows.map((r) => [r, find(r)]));
  const declared: [LinkRow, LinkRow][] = [];
  for (const r of rows) {
    for (const number of r.related) {
      const near = (holders.get(number) ?? []).filter((h) => h !== r && withinWindow(r, h));
      if (new Set(near.map((h) => known.get(h))).size !== 1) continue;
      const holder = near.find((h) => (format.uniqueAcrossCourts?.(number) ?? false) || backed(r, h));
      if (holder) declared.push([r, holder]);
    }
  }
  for (const [a, b] of declared) union(a, b);
  return [...groupBy(rows, find).values()];
}

/** Step 2 of planGroups for the acts sharing one number; `clusters` are the results of step 1. */
function linkLevels(clusters: LinkRow[][], unique: boolean, union: (a: LinkRow, b: LinkRow) => void): void {
  const top = (cluster: LinkRow[]) => Math.max(...cluster.map(level));
  const links: { lower: LinkRow[]; higher: LinkRow[] }[] = [];
  for (const higher of clusters) {
    const reviews = (h: LinkRow, l: LinkRow) => canReview(h, l) && (unique || backed(h, l));
    const lower = clusters.filter((c) => top(c) < top(higher) && higher.some((h) => c.some((l) => reviews(h, l))));
    if (unique) {
      for (const c of lower) union(higher[0]!, c[0]!);
      continue;
    }
    const nearest = lower.filter((c) => top(c) === Math.max(...lower.map(top)));
    if (nearest.length === 1) links.push({ lower: nearest[0]!, higher });
  }
  for (const { lower, higher } of links) {
    const rivals = links.filter((l) => l.lower === lower && top(l.higher) === top(higher));
    if (rivals.length === 1) union(higher[0]!, lower[0]!);
  }
}

/** The group id is the id of the earliest decision (date, instance, id). */
export function groupHead(group: LinkRow[]): LinkRow {
  return [...group].sort((a, b) => a.date.localeCompare(b.date) || level(a) - level(b) || a.id.localeCompare(b.id))[0]!;
}

/** Normalized related numbers of a decision, without its own number. */
export function relatedNumbers(value: unknown, own: string | null, normalize: (n: string) => string): string[] {
  if (!Array.isArray(value)) return [];
  const numbers = value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map(normalize);
  return [...new Set(numbers)].filter((n) => n !== own);
}

/**
 * Regroups the decisions of a jurisdiction, or, with `decisionIds`, everything connected to those decisions by case
 * numbers. The connected part is regrouped as a whole, so importing in parts gives the same groups as importing at
 * once: a new decision can join a whole group, bridge two groups, or make an earlier link ambiguous.
 * final_outcome of every group whose membership changed (new and old) is recomputed.
 * `groups` = number of groups with several decisions (among those containing `decisionIds`, if given).
 */
export async function linkInstances(
  args: { jurisdiction: string; decisionIds?: string[] },
  deps?: IngestDeps,
): Promise<{ groups: number }> {
  const db = depDb(deps);
  const registry = depRegistry(deps);
  const format = registry.jurisdiction(args.jurisdiction).manifest.caseNumber;
  const rows = await loadConnected(db, args.jurisdiction, args.decisionIds, format);
  const seeds = args.decisionIds && new Set(args.decisionIds);

  let groups = 0;
  const changed = new Set<string>();
  const moves: SQL[] = [];
  for (const group of planGroups(rows, format)) {
    const head = groupHead(group).id;
    if (group.length > 1 && (!seeds || group.some((r) => seeds.has(r.id)))) groups++;
    for (const r of group) {
      if (r.group === head) continue;
      changed.add(head);
      if (r.group) changed.add(r.group);
      moves.push(sql`(${r.id}::uuid, ${head}::uuid)`);
    }
  }
  await db.transaction(async (tx) => {
    for (let i = 0; i < moves.length; i += MOVE_BATCH) {
      const moved = sql`(values ${sql.join(moves.slice(i, i + MOVE_BATCH), sql`, `)}) as v(id, head)`;
      await tx.execute(sql`update decisions set case_group_id = v.head from ${moved} where decisions.id = v.id`);
      // keep cards in sync: statistics read the group id from case_cards
      await tx.execute(sql`update case_cards set case_group_id = v.head from ${moved} where case_cards.decision_id = v.id`);
    }
  });
  for (const g of changed) await computeFinalOutcome(g, { db: db as unknown as ExtractDb, registry });
  return { groups };
}

/** The column behind LinkRow.opening. */
export const openingText = sql<string | null>`case when ${decisions.instance} <> 'first' or ${decisions.metadata}->'relatedCaseNumbers' is not null then left(${decisions.text}, ${sql.raw(String(OPENING_CHARS))}) end`;

/** Decisions connected to the seeds by own or related numbers, or by their current group; without seeds, all. */
async function loadConnected(
  db: AnyDb,
  jurisdiction: string,
  seedIds: string[] | undefined,
  format: CaseNumberFormat,
): Promise<LinkRow[]> {
  const select = async (where?: ReturnType<typeof and>): Promise<LinkRow[]> => {
    const rows = await db
      .select({
        id: decisions.id,
        number: decisions.caseNumberNormalized,
        date: decisions.decisionDate,
        instance: decisions.instance,
        group: decisions.caseGroupId,
        court: decisions.court,
        related: sql<unknown>`${decisions.metadata}->'relatedCaseNumbers'`,
        opening: openingText,
      })
      .from(decisions)
      .where(and(eq(decisions.jurisdiction, jurisdiction), where));
    return rows.map((r) => ({ ...r, related: relatedNumbers(r.related, r.number, format.normalize) }));
  };
  if (!seedIds) return select();
  if (seedIds.length === 0) return [];

  const declarers = await select(sql`${decisions.metadata}->'relatedCaseNumbers' is not null`);
  const found = new Map<string, LinkRow>();
  const seen = { numbers: new Set<string>(), groups: new Set<string>() };
  let fresh = await select(inArray(decisions.id, seedIds));
  while (fresh.length > 0) {
    const numbers = new Set<string>();
    const groups = new Set<string>();
    for (const r of fresh) {
      found.set(r.id, r);
      for (const n of [r.number, ...r.related]) if (n && !seen.numbers.has(n)) numbers.add(n);
      if (r.group && !seen.groups.has(r.group)) groups.add(r.group);
    }
    for (const n of numbers) seen.numbers.add(n);
    for (const g of groups) seen.groups.add(g);
    const next = [
      ...(numbers.size ? await select(inArray(decisions.caseNumberNormalized, [...numbers])) : []),
      ...(groups.size ? await select(inArray(decisions.caseGroupId, [...groups])) : []),
      ...declarers.filter((d) => d.related.some((n) => numbers.has(n))),
    ];
    fresh = next.filter((r) => !found.has(r.id));
  }
  return [...found.values()];
}
