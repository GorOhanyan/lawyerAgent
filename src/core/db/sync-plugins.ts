/** Upserts registered jurisdictions and domains into the DB (FK targets for all scoped tables). */
import { sql } from "drizzle-orm";
import type { PluginRegistry } from "@/plugins/registry";
import type { Db } from "./index";
import { domains, jurisdictions } from "./schema";

export async function syncPlugins(db: Db, registry: PluginRegistry): Promise<void> {
  for (const j of registry.listJurisdictions()) {
    const m = j.manifest;
    const manifest = {
      ...m,
      caseNumber: { patterns: m.caseNumber.patterns, example: m.caseNumber.example },
      legislation: j.legislation.map((s) => ({ id: s.id, name: s.name })),
      practice: j.practice.map((s) => ({ id: s.id, name: s.name })),
    };
    await db
      .insert(jurisdictions)
      .values({ code: m.code, name: m.name, language: m.language, ftsConfig: m.ftsConfig, manifest })
      .onConflictDoUpdate({
        target: jurisdictions.code,
        set: { name: m.name, language: m.language, ftsConfig: m.ftsConfig, manifest, updatedAt: sql`now()` },
      });
  }
  for (const d of registry.listDomains()) {
    await db
      .insert(domains)
      .values({ slug: d.slug, area: d.area, name: d.name, taxonomy: d.taxonomy, outcomes: d.outcomes })
      .onConflictDoUpdate({
        target: domains.slug,
        set: { name: d.name, taxonomy: d.taxonomy, outcomes: d.outcomes, updatedAt: sql`now()` },
      });
  }
}
