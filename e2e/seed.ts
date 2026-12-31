/** Started by e2e/run.ts after the sample import: vectors of the chunks and two disputed cards for /review. */
import { eq, inArray } from "drizzle-orm";
import { closeDb, getDb, schema } from "@/core/db";
import { embedChunks } from "@/core/retrieval";

const VOTES = [
  { model: "fake/one", outcome: "granted", confidence: 0.6 },
  { model: "fake/two", outcome: "denied", confidence: 0.55 },
];

async function main() {
  console.log("chunks embedded:", (await embedChunks()).embedded);
  const db = getDb();
  const { decisions, caseCards, reviewQueue } = schema;
  const rows = await db.select().from(decisions).where(eq(decisions.domain, "civil/land")).orderBy(decisions.caseNumber).limit(2);
  if (rows.length !== 2) throw new Error("the sample corpus has no land decisions");
  // a repeated run starts with the same queue: its items go away with the cards
  await db.delete(caseCards).where(inArray(caseCards.decisionId, rows.map((d) => d.id)));
  for (const d of rows) {
    const scope = { jurisdiction: d.jurisdiction, domain: d.domain };
    const [card] = await db
      .insert(caseCards)
      .values({
        ...scope,
        decisionId: d.id,
        caseGroupId: d.caseGroupId,
        data: { summary: `Тестовая карточка дела ${d.caseNumber}` },
        outcome: "granted",
        labelStatus: "disputed",
        labelerVotes: VOTES,
      })
      .returning({ id: caseCards.id });
    await db.insert(reviewQueue).values({ ...scope, cardId: card!.id, reason: "outcome_disagreement", payload: { provisionalOutcome: "granted" } });
  }
  console.log("review items:", rows.length);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(closeDb);
