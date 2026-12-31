/**
 * CLI: pnpm regroup --j <code> [--dry] [--verbose]
 * Recomputes case numbers, dispute groups (case_group_id) and final outcomes of a jurisdiction from the stored
 * decisions and prints what changes. Run it after the rules in src/core/ingest/practice/link.ts,
 * src/core/extract/final-outcome.ts or the case number format have changed.
 *   --dry      only read and report
 *   --verbose  list every change instead of the first ones
 * Idempotent, no network, no LLM. Make a copy of the database before the first real run.
 */
import { parseArgs } from "node:util";
import { closeDb } from "@/core/db";
import { loadEnv } from "@/core/env";
import { regroup, type RegroupReport } from "@/core/ingest/practice";

const PREVIEW = 20;

export function formatReport(r: RegroupReport, opts: { dry: boolean; verbose: boolean }): string {
  const lines = [
    opts.dry ? "DRY RUN: nothing was written" : "Changes written",
    `decisions: ${r.decisions}, cards: ${r.cards}, disputes: ${r.disputes.before} -> ${r.disputes.after}`,
  ];
  const section = (title: string, items: string[]) => {
    lines.push("", `${title}: ${items.length}`, ...(opts.verbose ? items : items.slice(0, PREVIEW)).map((i) => `  ${i}`));
    if (!opts.verbose && items.length > PREVIEW) lines.push(`  ... ${items.length - PREVIEW} more (--verbose)`);
  };
  const show = (outcome: string | null) => outcome ?? "unknown";

  section("case numbers restored", r.numbers.map((n) => `${n.decisionId}  ${n.from} -> ${n.to}`));
  lines.push("", `decisions with repaired related numbers: ${r.related}`);
  section("decisions moved to another group", r.groups.map((g) => `${g.decisionId}  ${g.from ?? "none"} -> ${g.to}`));

  const transitions = new Map<string, number>();
  for (const f of r.finalOutcomes) {
    const key = `${show(f.from)} -> ${show(f.to)}`;
    transitions.set(key, (transitions.get(key) ?? 0) + 1);
  }
  lines.push("", "final outcomes by change:", ...[...transitions].sort((a, b) => b[1] - a[1]).map(([k, n]) => `  ${k}: ${n}`));
  section("cards with a new final outcome", r.finalOutcomes.map((f) => `${f.cardId}  ${show(f.from)} -> ${show(f.to)}  (decision ${f.decisionId})`));
  lines.push("", `cards updated in total (group, final outcome, overturned): ${r.cardsUpdated}`);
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
  const report = await regroup({ jurisdiction: values.j, dry: values.dry });
  console.log(formatReport(report, { dry: values.dry!, verbose: values.verbose! }));
}

if (process.argv[1]?.endsWith("regroup.ts")) {
  loadEnv();
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}
