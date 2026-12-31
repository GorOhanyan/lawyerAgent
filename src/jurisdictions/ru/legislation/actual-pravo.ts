/**
 * Legislation adapter: actual.pravo.gov.ru (official portal "Актуальные редакции", ФСО России).
 *
 * What the portal gives (verified 2026-11-08): the full list of editions of an act (ГК ч.1: 159 since 1994) with
 * dates, but the consolidated TEXT of an edition only from 01.03.2022 (older ones say "Подготовка текста
 * редакции") plus the initial text. So history is exact from the first edition with text; before that the text is
 * unknown and resolveProvision() finds nothing rather than a wrong wording (AGENTS.md rule 4: a norm in the
 * wording on the decision date, never a guess). The gaps are listed in acts.metadata.textGaps.
 *
 * Editions become revisions of one path (art:333/part:1) with valid_from = edition date and valid_to = date of the
 * next edition in the portal's list (text ready or not), unchanged paragraphs of consecutive editions are one revision.
 *
 * Env: PRAVO_ACTUAL_ACTS (comma-separated externalIds, default all), PRAVO_ACTUAL_FROM (default 2017-01-01: editions
 * that ended before are not loaded; the oldest decision in the base is from 2017), see actual-api.ts for the rest.
 */
import type { LegislationSource, RawAct, RawProvisionRevision, SyncOptions } from "@/plugins/registry";
import { createActualClient, type ActualClient, type ActualDoc, type ActualRedaction } from "./actual-api";
import { ACTUAL_CATALOG, type CatalogAct } from "./actual-catalog";
import { articleRevisions } from "./parse-act";
import { pravoHtmlToLines } from "./pravo-html";

export const DEFAULT_HISTORY_FROM = "2017-01-01";

type Row = Pick<RawProvisionRevision, "path" | "label" | "heading" | "text">;

/** One edition on the timeline: `rows` is null while the portal has no text for it. */
export interface TimelineEdition {
  date: string;
  /** Short reference to the amending act, stored in revision_ref. */
  ref: string;
  rows: Row[] | null;
}

/**
 * Pure fold of the editions of ONE document (ascending, one per date) into revisions.
 * `ended(i)`: an edition applies until the next one starts, whether or not its text is known.
 */
export function foldEditions(timeline: TimelineEdition[]): RawProvisionRevision[] {
  interface Run { rev: RawProvisionRevision; hash: string; lastIdx: number }
  const out: RawProvisionRevision[] = [];
  const open = new Map<string, Run>();
  timeline.forEach((ed, idx) => {
    if (!ed.rows) return;
    const validTo = timeline[idx + 1]?.date ?? null;
    const seen = new Set<string>(); // a path can repeat inside one edition (two numbered lists in an article): the first wins
    for (const row of ed.rows) {
      if (seen.has(row.path)) continue;
      seen.add(row.path);
      const hash = `${row.heading ?? ""}\n${row.text}`.replace(/\s+/g, " ");
      const run = open.get(row.path);
      if (run && run.hash === hash && run.lastIdx === idx - 1) {
        run.lastIdx = idx;
        run.rev.validTo = validTo;
        continue;
      }
      const rev: RawProvisionRevision = { ...row, validFrom: ed.date, validTo, revisionRef: ed.ref };
      open.set(row.path, { rev, hash, lastIdx: idx });
      out.push(rev);
    }
  });
  return out;
}

/** One edition per calendar day: the highest-numbered edition of the day contains all the others'. */
export function dedupeByDate(reds: ActualRedaction[]): ActualRedaction[] {
  const byDate = new Map<string, ActualRedaction>();
  for (const r of reds) {
    const prev = byDate.get(r.date);
    if (!prev || (r.ready && !prev.ready) || (r.ready === prev.ready && r.seq > prev.seq)) byDate.set(r.date, r);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Periods (from `from` on) for which the portal has no text: [start, end) with end = start of the next known text. */
export function textGaps(editions: Array<{ date: string; ready: boolean }>, from: string, today: string): Array<{ from: string; to: string | null }> {
  const gaps: Array<{ from: string; to: string | null }> = [];
  let start: string | null = null;
  for (const ed of editions) {
    if (ed.ready) {
      if (start !== null) {
        gaps.push({ from: start, to: ed.date });
        start = null;
      }
    } else if (start === null) start = ed.date;
  }
  if (start !== null) gaps.push({ from: start, to: null });
  return gaps.filter((g) => (g.to ?? today) > from);
}

export interface ActualSourceOptions {
  client?: ActualClient;
  /** Subset of catalog externalIds. */
  only?: string[];
  historyFrom?: string;
  today?: string;
  catalog?: CatalogAct[];
  log?: (msg: string) => void;
}

export function createActualPravoSource(o: ActualSourceOptions = {}): LegislationSource {
  const client = o.client ?? createActualClient();
  const catalog = o.catalog ?? ACTUAL_CATALOG;
  // Read lazily: the source object is created when the plugin registry loads, the CLI sets env after that.
  const onlyActs = () => o.only ?? (process.env.PRAVO_ACTUAL_ACTS?.split(",").map((s) => s.trim()).filter(Boolean) ?? []);
  const fromDate = () => o.historyFrom ?? process.env.PRAVO_ACTUAL_FROM ?? DEFAULT_HISTORY_FROM;
  const log = o.log ?? ((m: string) => console.error(m));

  async function resolveDoc(act: CatalogAct, number: string, date: string, restrictKinds?: boolean): Promise<ActualDoc> {
    const found = (await client.searchByNumber(number, { restrictKinds })).filter((d) => d.date === date);
    if (found.length !== 1) {
      throw new Error(`${act.externalId}: portal search "${number}" ${date} gave ${found.length} documents (expected 1)`);
    }
    return found[0]!;
  }

  return {
    id: "pravo-actual",
    name: "actual.pravo.gov.ru (официальный портал, актуальные редакции)",
    async *fetchActs(opts?: SyncOptions): AsyncIterable<RawAct> {
      let n = 0;
      const only = onlyActs();
      for (const c of catalog) {
        if (only.length && !only.includes(c.externalId)) continue;
        if (opts?.limit !== undefined && n >= opts.limit) return;
        n++;
        yield {
          externalId: c.externalId,
          kind: c.kind,
          title: c.title,
          shortTitle: c.shortTitle,
          number: c.number,
          adoptedAt: c.adoptedAt,
          url: "http://actual.pravo.gov.ru/",
          metadata: { source: "actual.pravo.gov.ru", citedBy: c.citedBy, docs: c.docs },
        };
      }
    },

    async *fetchRevisions(act: RawAct): AsyncIterable<RawProvisionRevision> {
      const c = catalog.find((x) => x.externalId === act.externalId);
      if (!c) throw new Error(`pravo-actual: act ${act.externalId} is not in the catalog`);
      const today = o.today ?? new Date().toISOString().slice(0, 10);
      const historyFrom = fromDate();
      const docsMeta: Array<Record<string, unknown>> = [];
      const gaps: Array<Record<string, unknown>> = [];
      let editionsTotal = 0;
      let editionsLoaded = 0;
      let firstText: string | undefined;
      let lastEdition: string | undefined;

      for (const d of c.docs) {
        const doc = await resolveDoc(c, d.number, d.date, d.restrictKinds);
        const all = await client.listRedactions(doc.hash);
        const timeline = dedupeByDate(all.filter((r) => r.date <= today));
        editionsTotal += timeline.length;
        const dates = timeline.map((r) => r.date);
        const wanted = timeline.map((r, i) => r.ready && (dates[i + 1] ?? "9999-12-31") > historyFrom);
        const editions: TimelineEdition[] = [];
        for (const [i, r] of timeline.entries()) {
          let rows: Row[] | null = null;
          if (wanted[i]) {
            const lines = pravoHtmlToLines(await client.redactionHtml(doc.hash, r));
            const parsed = articleRevisions(lines, r.date, "");
            if (parsed.length === 0) throw new Error(`${c.externalId}: edition ${r.date} (${r.redid}) has no articles after parsing`);
            rows = parsed.map(({ path, label, heading, text }) => ({ path, label, heading, text }));
            editionsLoaded++;
            firstText ??= r.date;
          }
          editions.push({ date: r.date, ref: `actual.pravo.gov.ru redid=${r.redid} ${r.caption.replace(/^\d+\.\s*(?:\*\s*)?/, "")}`.trim(), rows });
        }
        lastEdition = [lastEdition, dates.at(-1)].filter(Boolean).sort().at(-1);
        for (const g of textGaps(timeline, historyFrom, today)) gaps.push({ doc: d.number, ...g });
        docsMeta.push({ number: d.number, date: d.date, hash: doc.hash, state: doc.state, editions: timeline.length, withText: timeline.filter((r) => r.ready).length });
        log(`${c.externalId} ${d.number}: ${timeline.length} editions, ${timeline.filter((r) => r.ready).length} with text, ${editions.filter((e) => e.rows).length} loaded`);
        yield* foldEditions(editions);
      }

      act.metadata = {
        ...act.metadata,
        docs: docsMeta,
        editions: { total: editionsTotal, loaded: editionsLoaded, firstTextDate: firstText, lastEditionDate: lastEdition },
        textGaps: gaps,
        limitations:
          "Источник — официальный портал actual.pravo.gov.ru. Полный текст редакции там есть только с 01.03.2022 " +
          "(и исходный текст); для периодов из textGaps текст неизвестен, нормы за эти даты не подставляются.",
      };
    },
  };
}
