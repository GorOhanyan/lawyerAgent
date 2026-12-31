/**
 * CLI: pnpm proceedings:mark [--dry]
 * Classifies every decision via the jurisdiction manifest and merges `proceeding` into decisions.metadata, plus
 * `caseNumberFull` while the stored number is a truncated suffix (scripts/regroup.ts repairs the number itself).
 * Idempotent; never deletes.
 */
import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { closeDb, getDb, rowsOf, type Db } from "@/core/db";
import { loadEnv } from "@/core/env";
import { getRegistry } from "@/plugins/registry";

/** Decisions read and written at a time. */
const BATCH = 1000;

interface Row {
  id: string;
  jurisdiction: string;
  domain: string;
  court: string;
  case_number: string;
  proceeding: string | null;
  case_number_full: string | null;
  title: string | null;
  head: string;
  category: string | null;
}

/** All decisions in batches, ordered by id. */
async function* readDecisions(db: Pick<Db, "execute">): AsyncGenerator<Row[]> {
  let last: string | undefined;
  for (;;) {
    const rows = rowsOf<Row>(
      await db.execute(sql`select id, jurisdiction, domain, court, case_number,
        metadata->>'proceeding' as proceeding, metadata->>'caseNumberFull' as case_number_full,
        metadata->>'title' as title, left(text, 600) as head, metadata->>'category' as category
        from decisions ${last ? sql`where id > ${last}` : sql``} order by id limit ${BATCH}`),
    );
    yield rows;
    if (rows.length < BATCH) return;
    last = rows.at(-1)!.id;
  }
}

export async function main(argv: string[], deps: { db?: Pick<Db, "execute"> } = {}): Promise<void> {
  loadEnv();
  const { values } = parseArgs({ args: argv, options: { dry: { type: "boolean", default: false } } });
  const db = deps.db ?? getDb();
  const counts = new Map<string, number>();
  const nonCivil: string[] = [];
  let total = 0;
  let changed = 0;
  for await (const rows of readDecisions(db)) {
    total += rows.length;
    const patches: SQL[] = [];
    for (const r of rows) {
      const cls = getRegistry().jurisdiction(r.jurisdiction).manifest.proceedings;
      if (!cls) continue;
      const res = cls.classify({ caseNumber: r.case_number, title: r.title ?? undefined, textHead: r.head, category: r.category ?? undefined });
      const key = `${r.domain}\t${res.type}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (res.type !== "civil") nonCivil.push(`${r.id}\t${r.domain}\t${r.court}\t${r.case_number}\t${res.caseNumber}\t${res.type}`);
      const patch: Record<string, string> = {};
      if (r.proceeding !== res.type) patch.proceeding = res.type;
      if (res.caseNumber !== r.case_number && r.case_number_full !== res.caseNumber) patch.caseNumberFull = res.caseNumber;
      if (Object.keys(patch).length) patches.push(sql`(${r.id}::uuid, ${JSON.stringify(patch)}::jsonb)`);
    }
    changed += patches.length;
    if (patches.length && !values.dry) {
      await db.execute(sql`update decisions set metadata = metadata || v.patch
        from (values ${sql.join(patches, sql`, `)}) as v(id, patch) where decisions.id = v.id`);
    }
  }
  console.log(`decisions: ${total}, ${values.dry ? "would update" : "updated"}: ${changed}`);
  console.log("domain\ttype\tcount");
  for (const [k, v] of [...counts].sort()) console.log(`${k}\t${v}`);
  if (!values.dry || nonCivil.length) {
    console.log("\nnon-civil rows (id, domain, court, stored, full, type):");
    for (const l of nonCivil) console.log(l);
  }
}

if (process.argv[1]?.endsWith("mark-proceedings.ts")) {
  main(process.argv.slice(2)).finally(() => closeDb());
}
