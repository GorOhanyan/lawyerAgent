/**
 * The decision base without any LLM: composition of the corpus, full-text search over decisions.text
 * (Postgres FTS on the generated decisions.tsv, per-row fts_config) and the instances of one dispute.
 * Every query is restricted to one jurisdiction and an explicit list of registered domains.
 */
import { sql, type SQL } from "drizzle-orm";
import { dbOf, type AnalyticsDeps } from "@/core/analytics";
import { getRegistry } from "@/plugins/registry";

export const INSTANCE_LABELS: Record<string, string> = {
  first: "Первая инстанция",
  appeal: "Апелляция",
  cassation: "Кассация",
  supervisory: "Надзор",
  supreme: "Верховный суд",
  other: "Иная",
};

export const PAGE_SIZE = 20;
const MAX_QUERY_CHARS = 300;
/** Snippet markers: control characters never occur in decision texts, so splitting on them is safe. */
export const MARK_START = "\u0001";
export const MARK_END = "\u0002";

type Row = Record<string, unknown>;
const rowsOf = (res: unknown): Row[] => (res as { rows: Row[] }).rows;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? ""));

/** Domains registered for the jurisdiction (empty plugin list of jurisdictions = any). */
export function domainsOf(jurisdiction: string, deps: Pick<AnalyticsDeps, "registry"> = {}): { slug: string; name: string }[] {
  return (deps.registry ?? getRegistry())
    .listDomains()
    .filter((d) => !d.jurisdictions?.length || d.jurisdictions.includes(jurisdiction))
    .map((d) => ({ slug: d.slug, name: d.name }));
}

const inList = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

export interface DomainStat {
  slug: string;
  name: string;
  decisions: number;
  cases: number;
  courts: number;
  from: string | null;
  to: string | null;
}

export interface CorpusOverview {
  jurisdiction: string;
  total: number;
  cases: number;
  courts: number;
  regions: number;
  from: string | null;
  to: string | null;
  domains: DomainStat[];
}

/** What is in the base: decisions, cases (groups), courts and period per domain; zero rows for empty domains. */
export async function corpusOverview(jurisdiction: string, deps: AnalyticsDeps = {}): Promise<CorpusOverview> {
  const domains = domainsOf(jurisdiction, deps);
  const empty: CorpusOverview = { jurisdiction, total: 0, cases: 0, courts: 0, regions: 0, from: null, to: null, domains: [] };
  if (domains.length === 0) return empty;
  const db = dbOf(deps);
  const scope = sql`jurisdiction = ${jurisdiction} and domain in (${inList(domains.map((d) => d.slug))})`;
  const per = rowsOf(
    await db.execute(sql`
      select domain, count(*)::int as n, count(distinct coalesce(case_group_id, id))::int as cases,
             count(distinct court)::int as courts, min(decision_date) as dfrom, max(decision_date) as dto
      from decisions where ${scope} group by domain`),
  );
  const [tot] = rowsOf(
    await db.execute(sql`
      select count(*)::int as n, count(distinct coalesce(case_group_id, id))::int as cases, count(distinct court)::int as courts,
             count(distinct region)::int as regions, min(decision_date) as dfrom, max(decision_date) as dto
      from decisions where ${scope}`),
  );
  const by = new Map(per.map((r) => [String(r.domain), r]));
  return {
    jurisdiction,
    total: Number(tot?.n ?? 0),
    cases: Number(tot?.cases ?? 0),
    courts: Number(tot?.courts ?? 0),
    regions: Number(tot?.regions ?? 0),
    from: tot?.dfrom ? iso(tot.dfrom) : null,
    to: tot?.dto ? iso(tot.dto) : null,
    domains: domains
      .map((d) => {
        const r = by.get(d.slug);
        return {
          slug: d.slug,
          name: d.name,
          decisions: Number(r?.n ?? 0),
          cases: Number(r?.cases ?? 0),
          courts: Number(r?.courts ?? 0),
          from: r?.dfrom ? iso(r.dfrom) : null,
          to: r?.dto ? iso(r.dto) : null,
        };
      })
      .sort((a, b) => b.decisions - a.decisions || a.name.localeCompare(b.name, "ru")),
  };
}

/** Distinct regions present in the base (for filter lists). */
export async function listRegions(jurisdiction: string, deps: AnalyticsDeps = {}): Promise<string[]> {
  const domains = domainsOf(jurisdiction, deps);
  if (domains.length === 0) return [];
  const rows = rowsOf(
    await dbOf(deps).execute(sql`
      select distinct region from decisions
      where jurisdiction = ${jurisdiction} and domain in (${inList(domains.map((d) => d.slug))}) and region is not null
      order by region`),
  );
  return rows.map((r) => String(r.region));
}

/** Distinct court names (for the court field suggestions). */
export async function listCourts(jurisdiction: string, deps: AnalyticsDeps = {}): Promise<string[]> {
  const domains = domainsOf(jurisdiction, deps);
  if (domains.length === 0) return [];
  const rows = rowsOf(
    await dbOf(deps).execute(sql`
      select distinct court from decisions
      where jurisdiction = ${jurisdiction} and domain in (${inList(domains.map((d) => d.slug))})
      order by court`),
  );
  return rows.map((r) => String(r.court));
}

export interface DecisionSearch {
  jurisdiction: string;
  /** Text query (websearch syntax: "фраза", -слово); empty = newest first. */
  q?: string;
  /** One domain slug; empty = all registered domains of the jurisdiction. */
  domain?: string;
  /** Substring of the court name. */
  court?: string;
  region?: string;
  instance?: string;
  /** ISO dates, inclusive. */
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface DecisionHit {
  id: string;
  court: string;
  decision_date: string;
  case_number: string;
  instance: string;
  doc_type: string | null;
  domain: string;
  region: string | null;
  /** Fragment of the text; matched words are wrapped in MARK_START / MARK_END. */
  snippet: string;
}

export interface DecisionPage {
  total: number;
  page: number;
  pages: number;
  pageSize: number;
  items: DecisionHit[];
}

const HEADLINE_OPTS = `StartSel=${MARK_START}, StopSel=${MARK_END}, MaxWords=38, MinWords=18, ShortWord=2, MaxFragments=2, FragmentDelimiter=" … "`;

/** Full-text search over decisions with metadata filters; no embeddings, no LLM. */
export async function searchDecisions(args: DecisionSearch, deps: AnalyticsDeps = {}): Promise<DecisionPage> {
  const pageSize = Math.min(Math.max(args.pageSize ?? PAGE_SIZE, 1), 100);
  const allowed = domainsOf(args.jurisdiction, deps).map((d) => d.slug);
  const domains = args.domain ? allowed.filter((d) => d === args.domain) : allowed;
  if (domains.length === 0) return { total: 0, page: 1, pages: 0, pageSize, items: [] };

  const q = (args.q ?? "").trim().slice(0, MAX_QUERY_CHARS);
  const conds: SQL[] = [sql`d.jurisdiction = ${args.jurisdiction}`, sql`d.domain in (${inList(domains)})`];
  if (args.court?.trim()) conds.push(sql`d.court ilike ${`%${escapeLike(args.court.trim())}%`}`);
  if (args.region) conds.push(sql`d.region = ${args.region}`);
  if (args.instance) conds.push(sql`d.instance::text = ${args.instance}`);
  if (args.from) conds.push(sql`d.decision_date >= ${args.from}::date`);
  if (args.to) conds.push(sql`d.decision_date <= ${args.to}::date`);
  // A case number typed into the box matches the number column as well as the text.
  if (q) conds.push(sql`(d.tsv @@ websearch_to_tsquery(d.fts_config, ${q}) or d.case_number ilike ${`%${escapeLike(q)}%`})`);
  const where = sql.join(conds, sql` and `);
  const db = dbOf(deps);

  const [cnt] = rowsOf(await db.execute(sql`select count(*)::int as n from decisions d where ${where}`));
  const total = Number(cnt?.n ?? 0);
  const pages = Math.ceil(total / pageSize);
  const page = Math.min(Math.max(Math.trunc(args.page ?? 1), 1), Math.max(pages, 1));
  if (total === 0) return { total, page: 1, pages, pageSize, items: [] };

  const snippet = q
    ? sql`ts_headline(d.fts_config, d.text, websearch_to_tsquery(d.fts_config, ${q}), ${HEADLINE_OPTS})`
    : sql`substr(d.text, 1, 400)`;
  const order = q
    ? sql`ts_rank_cd(d.tsv, websearch_to_tsquery(d.fts_config, ${q})) desc, d.decision_date desc, d.id`
    : sql`d.decision_date desc, d.id`;
  const rows = rowsOf(
    await db.execute(sql`
      select d.id, d.court, d.decision_date, d.case_number, d.instance::text as instance, d.doc_type, d.domain, d.region,
             ${snippet} as snippet
      from decisions d where ${where}
      order by ${order}
      limit ${pageSize} offset ${(page - 1) * pageSize}`),
  );
  return {
    total,
    page,
    pages,
    pageSize,
    items: rows.map((r) => ({
      id: String(r.id),
      court: String(r.court),
      decision_date: iso(r.decision_date),
      case_number: String(r.case_number),
      instance: String(r.instance),
      doc_type: r.doc_type == null ? null : String(r.doc_type),
      domain: String(r.domain),
      region: r.region == null ? null : String(r.region),
      snippet: q ? String(r.snippet ?? "") : leadSnippet(String(r.snippet ?? "")),
    })),
  };
}

/** Without a query: the opening of the decision minus the УИД / case-number header lines. */
function leadSnippet(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !/^(УИД|Дело\s*№|№\s)/i.test(l));
  const s = lines.join(" ").replace(/\s+/g, " ");
  return s.length > 280 ? `${s.slice(0, 280).replace(/\s\S*$/, "")} …` : s;
}

export interface GroupMember {
  id: string;
  court: string;
  instance: string;
  doc_type: string | null;
  decision_date: string;
  case_number: string;
}

/** Other instances of the same dispute (shared case_group_id), oldest first. */
export async function caseGroupMembers(
  d: { id: string; caseGroupId: string | null; jurisdiction: string; domain: string },
  deps: AnalyticsDeps = {},
): Promise<GroupMember[]> {
  if (!d.caseGroupId) return [];
  const rows = rowsOf(
    await dbOf(deps).execute(sql`
      select id, court, instance::text as instance, doc_type, decision_date, case_number from decisions
      where jurisdiction = ${d.jurisdiction} and domain = ${d.domain} and case_group_id = ${d.caseGroupId} and id <> ${d.id}
      order by decision_date, id`),
  );
  return rows.map((r) => ({
    id: String(r.id),
    court: String(r.court),
    instance: String(r.instance),
    doc_type: r.doc_type == null ? null : String(r.doc_type),
    decision_date: iso(r.decision_date),
    case_number: String(r.case_number),
  }));
}

/** Splits a snippet into plain and highlighted parts (rendered as React nodes, never raw HTML). */
export function snippetParts(snippet: string): { text: string; hit: boolean }[] {
  const out: { text: string; hit: boolean }[] = [];
  const re = new RegExp(`${MARK_START}([^${MARK_END}]*)${MARK_END}`, "g");
  let last = 0;
  for (const m of snippet.matchAll(re)) {
    if (m.index > last) out.push({ text: snippet.slice(last, m.index), hit: false });
    out.push({ text: m[1]!, hit: true });
    last = m.index + m[0].length;
  }
  if (last < snippet.length) out.push({ text: snippet.slice(last).replace(new RegExp(`[${MARK_START}${MARK_END}]`, "g"), ""), hit: false });
  return out;
}

/** True when the LLM provider is configured; the report needs it, the base does not. */
export const llmConfigured = (): boolean => Boolean(process.env.OPENROUTER_API_KEY?.trim());
