/**
 * CLI for the legislation of the civil domains (actual.pravo.gov.ru, see src/jurisdictions/ru/legislation/actual-pravo.ts).
 *
 *   pnpm legislation:fetch [--act "ГК РФ" ...]   download + parse everything into data/legislation/actual (no database;
 *                                                polite: one request per PRAVO_ACTUAL_MIN_INTERVAL_MS, resumable)
 *   pnpm legislation:import [--act ...]          the same through ingestLegislation() into DATABASE_URL
 *                                                (= pnpm ingest --j ru --legislation --source pravo-actual); a copy of a
 *                                                PGlite folder is made first (data/pglite-bak-<date>-pre-legislation)
 *     --offline [--as-of YYYY-MM-DD]             read only the files downloaded before, never the network; a missing file
 *                                                is an error. --as-of: ignore editions that start later (the day the files
 *                                                were downloaded; default: today)
 *     --dry                                      only read and report what would change
 *   pnpm legislation:verify                      per-act counts, resolveProvision() on sample norms, and every norm that
 *                                                the domains' taxonomy.yaml / prompts cite
 */
import { cp, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { closeDb, getDb, schema } from "@/core/db";
import { isPgliteUrl } from "@/core/db/pglite";
import { loadEnv } from "@/core/env";
import { ingestLegislation, resolveProvision, type LegislationIngestStats } from "@/core/ingest/legislation";
import { actualConfigFromEnv, createActualClient } from "@/jurisdictions/ru/legislation/actual-api";
import { createActualPravoSource } from "@/jurisdictions/ru/legislation/actual-pravo";
import { ACTUAL_CATALOG, NOT_LOADED } from "@/jurisdictions/ru/legislation/actual-catalog";
import { eq, sql } from "drizzle-orm";

const JURISDICTION = "ru";

async function backupPglite(): Promise<string | null> {
  const url = process.env.DATABASE_URL ?? "";
  if (!isPgliteUrl(url)) return null;
  const dir = url.replace(/^pglite:\/\//, "");
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const target = `${dir.replace(/\/+$/, "")}-bak-${date}-pre-legislation`;
  try {
    await stat(target);
    return `${target} (already exists, kept)`;
  } catch {
    await cp(dir, target, { recursive: true });
    return target;
  }
}

async function fetchAll(only: string[]) {
  const source = createActualPravoSource({ only });
  const t0 = Date.now();
  let acts = 0;
  let revisions = 0;
  const failed: string[] = [];
  for await (const act of source.fetchActs()) {
    try {
      let n = 0;
      for await (const _rev of source.fetchRevisions(act)) n++;
      acts++;
      revisions += n;
      console.log(`${act.externalId}: ${n} revisions, ${JSON.stringify((act.metadata as { editions?: unknown }).editions)}`);
    } catch (err) {
      failed.push(act.externalId);
      console.log(`Error: ${act.externalId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`done: ${acts} acts, ${revisions} revisions in ${Math.round((Date.now() - t0) / 1000)} s${failed.length ? `; failed: ${failed.join(", ")}` : ""}`);
  if (failed.length) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

const SAMPLES: Array<{ act: string; path: string; label: string }> = [
  { act: "ГК РФ", path: "art:333", label: "ст. 333 ГК РФ" },
  { act: "ГК РФ", path: "art:333/part:1", label: "ч. 1 ст. 333 ГК РФ" },
  { act: "ГК РФ", path: "art:1155", label: "ст. 1155 ГК РФ" },
  { act: "ГК РФ", path: "art:317.1", label: "ст. 317.1 ГК РФ" },
  { act: "ТК РФ", path: "art:81", label: "ст. 81 ТК РФ" },
  { act: "ТК РФ", path: "art:81/item:2", label: "п. 2 ст. 81 ТК РФ" },
  { act: "СК РФ", path: "art:39", label: "ст. 39 СК РФ" },
  { act: "ЖК РФ", path: "art:30", label: "ст. 30 ЖК РФ" },
  { act: "ЗК РФ", path: "art:39.20", label: "ст. 39.20 ЗК РФ" },
  { act: "ГПК РФ", path: "art:79", label: "ст. 79 ГПК РФ" },
  { act: "2300-1", path: "art:15", label: "ст. 15 Закона о защите прав потребителей" },
  { act: "218-ФЗ", path: "art:61", label: "ст. 61 218-ФЗ" },
  { act: "218-ФЗ", path: "art:26/part:1/item:32", label: "п. 32 ч. 1 ст. 26 218-ФЗ" },
];
const SAMPLE_DATES = ["2017-06-01", "2022-03-01", "2023-06-01", "2025-01-01", new Date().toISOString().slice(0, 10)];

const ACT_PATTERNS: Array<{ re: string; act: string }> = [
  { re: "ГК(?:\\s+РФ)?", act: "ГК РФ" },
  { re: "ЖК(?:\\s+РФ)?", act: "ЖК РФ" },
  { re: "ЗК(?:\\s+РФ)?", act: "ЗК РФ" },
  { re: "СК(?:\\s+РФ)?", act: "СК РФ" },
  { re: "ТК(?:\\s+РФ)?", act: "ТК РФ" },
  { re: "ГПК(?:\\s+РФ)?", act: "ГПК РФ" },
  { re: "Закона\\s+о\\s+защите\\s+прав\\s+потребителей|ЗоЗПП|Закона?\\s+(?:РФ\\s+)?№\\s*2300-1", act: "2300-1" },
  ...ACTUAL_CATALOG.filter((c) => c.kind === "law" && /ФЗ$/.test(c.number)).map((c) => ({ re: `Закон[а-я]*\\s+№\\s*${c.number}`, act: c.externalId })),
];

interface CitedNorm { source: string; act: string; article: string; part?: string; item?: string; raw: string }

/** Norm references from the taxonomies and prompts: "п. 32 ч. 1 ст. 26 Закона № 218-ФЗ", "ст. 17, 21–24 ГК РФ". */
export function extractCitedNorms(text: string, source: string): CitedNorm[] {
  const out: CitedNorm[] = [];
  const num = "\\d+(?:\\.\\d+)?";
  const list = `${num}(?:\\s*[–-]\\s*${num})?(?:\\s*(?:,|и)\\s*${num}(?:\\s*[–-]\\s*${num})?)*`;
  const acts = ACT_PATTERNS.map((a) => `(${a.re})`).join("|");
  const re = new RegExp(`(?:п\\.\\s*(${num})\\s+)?(?:ч\\.\\s*(${num})\\s+)?ст(?:\\.|атьи|атья|атьями)?\\s*(${list})\\s*(?:\\([^)]{0,60}\\)\\s*)?(?:${acts})`, "gu");
  for (const m of text.matchAll(re)) {
    const actIdx = m.slice(4).findIndex((g) => g !== undefined);
    if (actIdx < 0) continue;
    const act = ACT_PATTERNS[actIdx]!.act;
    for (const part of m[3]!.split(/\s*(?:,|и)\s*/)) {
      const range = /^(\d+)\s*[–-]\s*(\d+)$/.exec(part.trim());
      const articles = range && Number(range[2]) - Number(range[1]) < 80 ? Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => String(Number(range[1]) + i)) : [part.trim().replace(/\s*[–-].*$/, "")];
      for (const article of articles) out.push({ source, act, article, part: m[2], item: m[1], raw: m[0].trim() });
    }
  }
  return out;
}

async function collectDomainTexts(): Promise<Array<{ source: string; text: string }>> {
  const root = join(process.cwd(), "src", "domains");
  const out: Array<{ source: string; text: string }> = [];
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "__fixtures__" && e.name !== "fixtures") await walk(p);
      } else if (e.name === "taxonomy.yaml" || (e.name === "index.ts" && dir.endsWith("prompts"))) {
        out.push({ source: p.slice(root.length + 1), text: await readFile(p, "utf8") });
      }
    }
  };
  await walk(root);
  return out;
}

async function verify() {
  const db = getDb();
  const rows = await db.execute(sql`
    select a.external_id as act, a.short_title as short, count(distinct p.path)::int as paths,
           count(*)::int as revisions, count(*) filter (where p.path ~ '^art:[^/]+$')::int as articles,
           min(p.valid_from)::text as first_from, count(*) filter (where p.valid_to is null)::int as in_force,
           (a.metadata->'editions'->>'total') as editions, (a.metadata->'editions'->>'firstTextDate') as first_text
    from acts a left join provisions p on p.act_id = a.id
    where a.jurisdiction = ${JURISDICTION} group by a.id order by a.external_id`);
  console.log("\n== acts ==");
  console.table(rows.rows);

  const actRows = await db.select({ id: schema.acts.id, ext: schema.acts.externalId, short: schema.acts.shortTitle }).from(schema.acts);
  const actId = (ext: string) => actRows.find((a) => a.ext === ext)?.id;

  console.log("\n== resolveProvision on sample norms ==");
  for (const s of SAMPLES) {
    const res: string[] = [];
    for (const date of SAMPLE_DATES) {
      const hit = await resolveProvision({ jurisdiction: JURISDICTION, actId: s.act, path: s.path, date });
      res.push(`${date}: ${hit ? (hit.changedSince ? "yes (changed since)" : "yes") : "—"}`);
    }
    console.log(`${s.label.padEnd(42)} ${res.join(" | ")}`);
  }

  const today = new Date().toISOString().slice(0, 10);
  const texts = await collectDomainTexts();
  const cited = texts.flatMap((t) => extractCitedNorms(t.text, t.source));
  const unique = new Map<string, CitedNorm>();
  for (const c of cited) unique.set(`${c.act}|${c.article}|${c.part ?? ""}|${c.item ?? ""}`, c);
  const unresolved: Array<{ ref: string; reason: string }> = [];
  let ok = 0;
  for (const c of unique.values()) {
    const id = actId(c.act);
    const ref = `${[c.item && `п. ${c.item}`, c.part && `ч. ${c.part}`, `ст. ${c.article}`].filter(Boolean).join(" ")} ${c.act} [${c.source}]`;
    if (!id) {
      unresolved.push({ ref, reason: "акт не загружен" });
      continue;
    }
    const paths = [c.item && c.part ? `art:${c.article}/part:${c.part}/item:${c.item}` : null, c.part ? `art:${c.article}/part:${c.part}` : null, `art:${c.article}`].filter((p): p is string => !!p);
    let found: string | null = null;
    for (const path of paths) {
      if (await resolveProvision({ jurisdiction: JURISDICTION, actId: id, path, date: today })) {
        found = path;
        break;
      }
    }
    if (found) ok++;
    else unresolved.push({ ref, reason: "в действующей редакции такой статьи нет в базе" });
  }
  console.log(`\n== norms cited by the domains' taxonomy/prompts: ${unique.size} distinct, resolved ${ok}, unresolved ${unresolved.length} ==`);
  for (const u of unresolved) console.log(`  ✗ ${u.ref} — ${u.reason}`);
  console.log("\n== cited but deliberately not loaded ==");
  for (const n of NOT_LOADED) console.log(`  - ${n.ref}: ${n.reason}`);
}

// ---------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------

export function formatImport(stats: LegislationIngestStats, dry: boolean): string {
  const lines = [
    dry ? "DRY RUN: nothing was written" : "Changes written",
    `acts: ${stats.acts}, provisions: ${stats.provisions}, revisions without changes: ${stats.skipped}`,
  ];
  let toEmbed = 0;
  for (const c of stats.changes) {
    toEmbed += c.articlesToEmbed;
    lines.push(
      `  ${c.act}: articles corrected ${c.articlesChanged} (characters +${c.charsAdded} -${c.charsRemoved}), new revisions ${c.newRevisions}, ` +
        `texts replaced ${c.textChanged}, only dates changed ${c.datesChanged}, duplicates removed ${c.removed}, embeddings reset ${c.embeddingsReset}, articles to embed ${c.articlesToEmbed}`,
    );
  }
  lines.push(`acts with changes: ${stats.changes.length}, articles in force without an embedding in them: ${toEmbed}`);
  for (const e of stats.errors) lines.push(`Error: ${e.ref}: ${e.error}`);
  return lines.join("\n");
}

/** The latest edition that an earlier import knew of, per act. */
async function storedEditions(only: string[]): Promise<{ act: string; lastEdition: string }[]> {
  const rows = await getDb()
    .select({ act: schema.acts.externalId, lastEdition: sql<string | null>`${schema.acts.metadata}->'editions'->>'lastEditionDate'` })
    .from(schema.acts)
    .where(eq(schema.acts.jurisdiction, JURISDICTION));
  return rows.flatMap((r) => (r.lastEdition && (!only.length || only.includes(r.act)) ? [{ act: r.act, lastEdition: r.lastEdition }] : []));
}

async function importAll(only: string[], opts: { dry: boolean; offline: boolean; asOf?: string }) {
  if (opts.asOf && !/^\d{4}-\d{2}-\d{2}$/.test(opts.asOf)) throw new Error("--as-of must be a date: YYYY-MM-DD");
  const today = opts.asOf ?? new Date().toISOString().slice(0, 10);
  const newer = (await storedEditions(only)).filter((a) => a.lastEdition > today);
  if (newer.length) {
    const list = newer.map((a) => `${a.act} ${a.lastEdition}`).join(", ");
    throw new Error(`the database already has editions later than ${today}, this import would undo them: ${list}`);
  }
  if (!opts.dry) {
    const bak = await backupPglite();
    if (bak) console.log(`backup: ${bak}`);
  }
  const client = createActualClient({ ...actualConfigFromEnv(), offline: opts.offline });
  const source = createActualPravoSource({ client, today, ...(only.length ? { only } : {}) });
  const stats = await ingestLegislation({ jurisdiction: JURISDICTION, dry: opts.dry, fromCache: opts.offline }, { source });
  console.log(formatImport(stats, opts.dry));
  if (stats.errors.length) process.exitCode = 1;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      act: { type: "string", multiple: true },
      dry: { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      "as-of": { type: "string" },
    },
  });
  const cmd = positionals[0];
  const only = values.act ?? [];
  if (cmd === "fetch") return fetchAll(only);
  if (cmd === "import") return importAll(only, { dry: values.dry!, offline: values.offline!, asOf: values["as-of"] });
  if (cmd === "verify") return verify();
  throw new Error("usage: tsx scripts/legislation.ts fetch|import|verify [--act <externalId> ...] [--offline] [--as-of <date>] [--dry]");
}

if (process.argv[1]?.endsWith("legislation.ts")) {
  loadEnv();
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}
