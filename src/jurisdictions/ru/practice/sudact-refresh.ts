/**
 * Brings stored sudact decisions up to the current parser without downloading anything: the date, the level of the
 * court and the instance are recomputed from the stored text, title and court name. A repeated import cannot do this,
 * it skips texts that are already stored. The text itself is never touched (quotes point into it by offset).
 */
import { and, eq, sql } from "drizzle-orm";
import { schema } from "@/core/db";
import { depDb, type IngestDeps } from "@/core/ingest/practice/store";
import { extractDecisionMeta, findDate, matchCourt } from "./document-meta";
import { instanceOf, pickDecisionDate } from "./sudact-parse";

const { decisions } = schema;

const UNKNOWN_COURT = "Суд не определён";
/** The header parsers read no further than this. */
const HEAD_CHARS = 3000;
/** The two messages of pickDecisionDate: replaced on every refresh. */
const DATE_WARNING_RE = /^(?:decision date from the text|text header date) /;

export interface RefreshReport {
  checked: number;
  /** Decisions with any change, and how many of them change each field. */
  changed: number;
  decisionDate: number;
  courtCode: number;
  instance: number;
}

export async function refreshSudact(args: { dry?: boolean } = {}, deps?: IngestDeps): Promise<RefreshReport> {
  const db = depDb(deps);
  const rows = await db
    .select({
      id: decisions.id,
      court: decisions.court,
      courtCode: decisions.courtCode,
      instance: decisions.instance,
      docType: decisions.docType,
      decisionDate: decisions.decisionDate,
      text: sql<string>`left(${decisions.text}, ${HEAD_CHARS})`,
      metadata: decisions.metadata,
    })
    .from(decisions)
    .where(and(eq(decisions.jurisdiction, "ru"), sql`${decisions.metadata}->>'vendor' = 'sudact'`));

  const report: RefreshReport = { checked: rows.length, changed: 0, decisionDate: 0, courtCode: 0, instance: 0 };
  const patches: { id: string; set: Partial<typeof decisions.$inferInsert> }[] = [];
  for (const r of rows) {
    const metadata = { ...(r.metadata as Record<string, unknown>) };
    const warnings = Array.isArray(metadata.sudactWarnings) ? (metadata.sudactWarnings as string[]) : [];
    // a page without a court left it to the text: read it again, the old parser may have taken a quoted one
    const court = warnings.includes("court not found") ? (extractDecisionMeta(r.text).court ?? UNKNOWN_COURT) : r.court;
    const level = court === UNKNOWN_COURT ? undefined : matchCourt(court);
    const titleDate = typeof metadata.title === "string" ? findDate(metadata.title) : undefined;
    const picked = titleDate ? pickDecisionDate(titleDate, r.text) : undefined;
    const next = {
      court,
      courtCode: level?.code ?? null,
      instance: instanceOf(r.docType ?? undefined, level?.code) ?? extractDecisionMeta(r.text).instance ?? ("other" as const),
      decisionDate: picked?.decisionDate ?? r.decisionDate,
    };

    const fields = (["decisionDate", "courtCode", "instance"] as const).filter((f) => next[f] !== r[f]);
    if (fields.length === 0 && next.court === r.court) continue;
    report.changed++;
    for (const f of fields) report[f]++;
    if (picked && next.decisionDate !== r.decisionDate) {
      delete metadata.sudactDate;
      if (picked.sudactDate) metadata.sudactDate = picked.sudactDate;
      const kept = warnings.filter((w) => !DATE_WARNING_RE.test(w));
      metadata.sudactWarnings = picked.warning ? [...kept, picked.warning] : kept;
    }
    patches.push({ id: r.id, set: { ...next, metadata } });
  }

  if (!args.dry && patches.length) {
    await db.transaction(async (tx) => {
      for (const p of patches) await tx.update(decisions).set(p.set).where(eq(decisions.id, p.id));
    });
  }
  return report;
}
