/**
 * CLI: pnpm provisions:relink --j <code> [--dry] [--verbose]
 * Checks the link of every norm cited in the stored cards against the reference as written in the decision, corrects or
 * removes wrong links and prints what changes. Run it after the legislation was imported again or after the rules in
 * src/core/extract/provisions.ts or the jurisdiction's reference parser have changed.
 *   --dry      only read and report
 *   --verbose  list every change instead of the first ones
 * Idempotent, no network, no LLM. Make a copy of the database before the first real run.
 */
import { parseArgs } from "node:util";
import { closeDb } from "@/core/db";
import { loadEnv } from "@/core/env";
import { relinkProvisions, type LinkChange, type RelinkReport } from "@/core/extract";

const PREVIEW = 20;

const KINDS: [LinkChange["kind"], string][] = [
  ["act", "moved to the act named in the reference"],
  ["unit", "moved to the article, part or item named in the reference"],
  ["edition", "moved to the edition in force on the decision date"],
  ["linked", "empty links filled"],
  ["removed", "wrong links removed (the right norm is not in the database or not clear)"],
];

export function formatReport(r: RelinkReport, opts: { dry: boolean; verbose: boolean }): string {
  const lines = [
    opts.dry ? "DRY RUN: nothing was written" : "Changes written",
    `links: ${r.links}, confirmed: ${r.confirmed}, changed: ${r.changes.length}`,
  ];
  for (const [kind, title] of KINDS) {
    const items = r.changes
      .filter((c) => c.kind === kind)
      .map((c) => `  ${c.cardId}  ${c.date}  "${c.rawRef}": ${c.from ?? "none"} -> ${c.to ?? "none"}`);
    lines.push("", `${title}: ${items.length}`, ...(opts.verbose ? items : items.slice(0, PREVIEW)));
    if (!opts.verbose && items.length > PREVIEW) lines.push(`  ... ${items.length - PREVIEW} more (--verbose)`);
  }
  lines.push("", `only the "changed since" flag corrected: ${r.changedSince}`);
  lines.push("", "references that could not be resolved, the norm was left as it was (with a link / without):");
  for (const [reason, n] of Object.entries(r.untouched)) lines.push(`  ${reason}: ${n.linked} / ${n.empty}`);
  lines.push("", `cards updated in total: ${r.cardsUpdated}`);
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      j: { type: "string" },
      dry: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
    },
  });
  if (!values.j) throw new Error("--j <jurisdiction> is required");
  const report = await relinkProvisions({ jurisdiction: values.j, dry: values.dry });
  console.log(formatReport(report, { dry: values.dry!, verbose: values.verbose! }));
}

if (process.argv[1]?.endsWith("relink-provisions.ts")) {
  loadEnv();
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}
