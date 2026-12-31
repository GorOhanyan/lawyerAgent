import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveReviewItem, type ReviewDecision } from "@/app/_lib/review";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { createTestDb } from "@/core/ingest/practice/testing";
import { MockProvider, createTestClient, testModels } from "@/core/llm/testing";
import { getRegistry } from "@/plugins/registry";
import { computeFinalOutcome, enqueueReview, extractCard, fullCardSchema, labelOutcome, verifyQuote, type ExtractDb } from "./index";

const J = "ru";
const D = "civil/housing";
const registry = getRegistry();
const [m1, m2, m3] = testModels.council as [string, string, string];

let db: ExtractDb;
let close: () => Promise<void>;
let seq = 0;

const Q_FACT = "Ответчик добровольно выехал из квартиры на постоянное место жительства";
const Q_NORM = "в соответствии с ч. 3 ст. 83 Жилищного кодекса Российской Федерации";
const text = (marker: string) =>
  `РЕШЕНИЕ ${marker}\nСуд установил, что ${Q_FACT} в 2018 году.\nДоказательств вынужденного\nвыезда не представлено; ${Q_NORM}, иск подлежит удовлетворению.\nРЕШИЛ: иск удовлетворить.`;

async function insertDecision(o: { marker: string; instance?: "first" | "appeal" | "cassation"; date?: string; group?: string }) {
  const body = text(o.marker);
  const [row] = await db
    .insert(schema.decisions)
    .values({
      jurisdiction: J, domain: D, court: "Суд", instance: o.instance ?? "first",
      decisionDate: o.date ?? "2020-06-01", caseNumber: `2-${++seq}/2020`, text: body,
      contentHash: `hash-${seq}`, ftsConfig: "russian", caseGroupId: o.group,
    })
    .returning();
  return row!;
}

const extractReply = {
  topics: ["social_tenancy.voluntary_departure", "social_tenancy", "no.such.topic"],
  summary: "Наймодатель просит признать ответчика утратившим право пользования. Суд иск удовлетворил.",
  claims: ["признать утратившим право пользования жилым помещением"],
  factors: [
    { factor: "voluntary_departure", label: "Добровольный выезд", direction: "pro", quote: Q_FACT },
    { factor: "invented", label: null, direction: "pro", quote: "Суд признал, что ответчик находился в местах лишения свободы" },
    { factor: "causal_link_unproven", label: null, direction: "pro", quote: "Доказательств вынужденного выезда не представлено" }, // re-wrapped line
  ],
  provisions: [
    { raw_ref: "ч. 3 ст. 83 ЖК РФ", act: "ЖК РФ", article: "83", part: "3", item: null, quote: Q_NORM },
    { raw_ref: "п. 7 ст. 999 ГК РФ", act: "ГК РФ", article: "999", part: null, item: "7", quote: "выдуманная цитата о норме которой нет" },
  ],
  overturned: null,
  defendant_type: "individual_owner",
  expert_examination: false,
  limitation_applied: null,
  penalty_reduced_art_333: null,
  moratorium_applied: null,
  minor_involved: false,
  claim_amount_rub: null,
  awarded_amount_rub: null,
};

const vote = (outcome: string | null, confidence = 0.9) => ({ outcome, confidence });
const client = (votes: [unknown, unknown, unknown], extract: object | ((r: never) => object) = extractReply) =>
  createTestClient(new MockProvider({ [testModels.extract]: extract as never, [m1]: votes[0] as never, [m2]: votes[1] as never, [m3]: votes[2] as never })).llm;

beforeAll(async () => {
  ({ db, close } = (await createTestDb()) as unknown as { db: ExtractDb; close: () => Promise<void> });
  await syncPlugins(db as never, registry);
  const [act] = await db
    .insert(schema.acts)
    .values({ jurisdiction: J, externalId: "zhk", kind: "code", title: "Жилищный кодекс Российской Федерации", shortTitle: "ЖК РФ", number: "188-ФЗ" })
    .returning();
  const rev = (validFrom: string, validTo: string | null, t: string) => ({
    actId: act!.id, jurisdiction: J, path: "art:83/part:3", label: "ч. 3 ст. 83", text: t, validFrom, validTo, contentHash: t, ftsConfig: "russian",
  });
  await db.insert(schema.provisions).values([rev("2005-03-01", "2022-01-01", "Редакция 2005"), rev("2022-01-01", null, "Редакция 2022")]);
});
afterAll(() => close());

describe("extractCard", () => {
  it("builds a valid card, keeps only verbatim quotes, resolves norms on the decision date, labels by the council", async () => {
    const dec = await insertDecision({ marker: "A" });
    const r = await extractCard(dec.id, { db, registry, llm: client([vote("granted"), vote("granted"), vote("granted")]) });

    expect(r.labelStatus).toBe("agreed");
    expect(r.costUsd).toBeGreaterThan(0);
    expect(fullCardSchema(registry.domain(D).cardSchema).safeParse(r.card).success).toBe(true);
    expect(r.card.outcome).toBe("granted");
    // taxonomy: parent added, unknown dropped
    expect(r.card.topics.sort()).toEqual(["social_tenancy", "social_tenancy.voluntary_departure"]);

    // quotes: genuine + re-wrapped accepted, invented dropped; offsets are exact
    const factors = await db.select().from(schema.cardFactors).where(eq(schema.cardFactors.cardId, r.cardId));
    expect(factors.map((f) => f.factor).sort()).toEqual(["causal_link_unproven", "voluntary_departure"]);
    for (const f of factors) {
      expect(dec.text.slice(f.startOffset, f.endOffset)).toBe(f.quote);
      expect(verifyQuote(dec.text, f.quote, f.startOffset, f.endOffset)).toBe(true);
      expect(f.quoteVerified).toBe(true);
    }
    expect(r.card.factors).toHaveLength(2);
    expect(r.warnings?.some((w) => w.includes('factor "invented"'))).toBe(true);
    expect(r.warnings?.some((w) => w.includes('topic "no.such.topic"'))).toBe(true);

    // norms: edition in force on 2020-06-01 + changedSince; unknown act kept unresolved
    const provs = await db.select().from(schema.cardProvisions).where(eq(schema.cardProvisions.cardId, r.cardId));
    const resolved = provs.find((p) => p.rawRef === "ч. 3 ст. 83 ЖК РФ")!;
    const [old] = await db.select().from(schema.provisions).where(eq(schema.provisions.text, "Редакция 2005"));
    expect(resolved.provisionId).toBe(old!.id);
    expect(resolved.changedSince).toBe(true);
    expect(dec.text.slice(resolved.startOffset!, resolved.endOffset!)).toBe(Q_NORM);
    const unresolved = provs.find((p) => p.rawRef.startsWith("п. 7"))!;
    expect(unresolved.provisionId).toBeNull();
    expect(unresolved.quote).toBeNull(); // invented quote dropped too

    const [row] = await db.select().from(schema.caseCards).where(eq(schema.caseCards.id, r.cardId));
    expect(row).toMatchObject({ outcome: "granted", finalOutcome: "granted", labelStatus: "agreed", jurisdiction: J, domain: D });
    expect(row!.labelerVotes).toHaveLength(3);
    expect(await db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.cardId, r.cardId))).toHaveLength(0);
  });

  it("re-extraction replaces the card instead of duplicating it", async () => {
    const dec = await insertDecision({ marker: "B" });
    const deps = { db, registry, llm: client([vote("granted"), vote("granted"), vote("granted")]) };
    const a = await extractCard(dec.id, deps);
    const b = await extractCard(dec.id, deps);
    expect(b.cardId).toBe(a.cardId);
    expect(await db.select().from(schema.cardFactors).where(eq(schema.cardFactors.cardId, a.cardId))).toHaveLength(2);
  });
});

describe("outcome labeling", () => {
  it("one dissenting member: provisional majority, disputed, review_queue entry (once)", async () => {
    const dec = await insertDecision({ marker: "C" });
    const llm = client([vote("granted"), vote("granted"), vote("denied")]);
    const r = await extractCard(dec.id, { db, registry, llm });
    expect(r.labelStatus).toBe("disputed");
    expect(r.card.outcome).toBe("granted");

    const [row] = await db.select().from(schema.caseCards).where(eq(schema.caseCards.id, r.cardId));
    expect(row).toMatchObject({ outcome: "granted", labelStatus: "disputed" });
    const q = await db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.cardId, r.cardId));
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ reason: "outcome_disagreement", status: "open", jurisdiction: J, domain: D });
    expect((q[0]!.payload as { votes: { model: string; outcome: string }[] }).votes.map((v) => v.outcome).sort()).toEqual(["denied", "granted", "granted"]);

    // labeling again does not duplicate the open item
    expect(await labelOutcome(r.cardId, { db, registry, llm })).toEqual({ outcome: "granted", needsReview: true });
    expect(await db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.cardId, r.cardId))).toHaveLength(1);
  });

  it("three different answers: no quorum, outcome null, disputed", async () => {
    const dec = await insertDecision({ marker: "D" });
    const r = await extractCard(dec.id, { db, registry, llm: client([vote("granted"), vote("denied"), vote("partially_granted")]) });
    expect(r.labelStatus).toBe("disputed");
    const [row] = await db.select().from(schema.caseCards).where(eq(schema.caseCards.id, r.cardId));
    expect(row!.outcome).toBeNull();
    expect(row!.finalOutcome).toBeNull();
  });

  it("a failed member sends the card to review even if the others agree", async () => {
    const dec = await insertDecision({ marker: "E" });
    const r = await extractCard(dec.id, { db, registry, llm: client([vote("denied"), vote("denied"), new Error("provider down")]) });
    expect(r.labelStatus).toBe("disputed");
    expect(r.card.outcome).toBe("denied");
  });

  it("unanimous but low confidence goes to review with its own reason", async () => {
    const dec = await insertDecision({ marker: "F" });
    const r = await extractCard(dec.id, { db, registry, llm: client([vote("denied", 0.9), vote("denied", 0.4), vote("denied", 0.8)]) });
    expect(r.labelStatus).toBe("disputed");
    const [q] = await db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.cardId, r.cardId));
    expect(q!.reason).toBe("outcome_low_confidence");
  });

  it("two labelers (labelerModels) must agree", async () => {
    const dec = await insertDecision({ marker: "G" });
    const llm = client([vote("granted"), vote("denied"), vote("granted")]);
    const r = await extractCard(dec.id, { db, registry, llm, labelerModels: [m1, m3] });
    expect(r.labelStatus).toBe("agreed");
  });

  it("does not overwrite a human-verified label", async () => {
    const dec = await insertDecision({ marker: "H" });
    const llm = client([vote("granted"), vote("granted"), vote("granted")]);
    const r = await extractCard(dec.id, { db, registry, llm });
    await db.update(schema.caseCards).set({ labelStatus: "human_verified", outcome: "denied" }).where(eq(schema.caseCards.id, r.cardId));
    expect(await labelOutcome(r.cardId, { db, registry, llm })).toEqual({ outcome: "denied", needsReview: false });
  });
});

describe("a lawyer decides while the models are working", () => {
  const confirm: ReviewDecision = { action: "confirm", outcome: "denied" };
  const rows = async (cardId: string) => ({
    card: (await db.select().from(schema.caseCards).where(eq(schema.caseCards.id, cardId)))[0]!,
    queue: await db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.cardId, cardId)),
  });
  /** A disputed card with an open review item, and a reply that lets the lawyer resolve it before answering. */
  async function disputed(marker: string, decision: ReviewDecision) {
    const dec = await insertDecision({ marker });
    const { cardId } = await extractCard(dec.id, { db, registry, llm: client([vote("granted"), vote("granted"), vote("denied")]) });
    const [item] = (await rows(cardId)).queue;
    const lawyer = <T>(reply: T) =>
      (async () => {
        await resolveReviewItem({ itemId: item!.id, decision }, { db: db as never, registry });
        return reply;
      }) as never;
    return { dec, cardId, lawyer };
  }

  it.each([
    ["L1", "dispute", vote("granted"), vote("denied")],
    ["L2", "agreement", vote("granted"), vote("granted")],
  ])("%s: a confirmation during the vote survives a council %s", async (marker, _, second, third) => {
    const { cardId, lawyer } = await disputed(marker, confirm);
    const llm = client([lawyer(vote("granted")), second, third]);

    expect(await labelOutcome(cardId, { db, registry, llm })).toEqual({ outcome: "denied", needsReview: false });
    const { card, queue } = await rows(cardId);
    expect(card).toMatchObject({ labelStatus: "human_verified", outcome: "denied", finalOutcome: "denied" });
    expect(card.data.outcome).toBe("denied");
    expect(queue.map((q) => q.status)).toEqual(["resolved"]);
  });

  it("a rejection during the vote survives it too", async () => {
    const { cardId, lawyer } = await disputed("L3", { action: "reject" });
    await labelOutcome(cardId, { db, registry, llm: client([lawyer(vote("granted")), vote("granted"), vote("denied")]) });
    const { card, queue } = await rows(cardId);
    expect(card.labelStatus).toBe("rejected");
    expect(queue.map((q) => q.status)).toEqual(["dismissed"]);
  });

  it("a confirmation during a re-extraction keeps the card and its factors", async () => {
    const { dec, cardId, lawyer } = await disputed("L4", confirm);
    const llm = client([vote("granted"), vote("granted"), vote("granted")], lawyer({ ...extractReply, factors: [] }));

    const r = await extractCard(dec.id, { db, registry, llm });
    expect(r).toMatchObject({ cardId, labelStatus: "human_verified", skipped: "human_verified" });
    const { card, queue } = await rows(cardId);
    expect(card).toMatchObject({ labelStatus: "human_verified", outcome: "denied" });
    expect(queue).toHaveLength(1);
    expect(await db.select().from(schema.cardFactors).where(eq(schema.cardFactors.cardId, cardId))).toHaveLength(2);
  });
});

describe("case groups", () => {
  const marked = (req: { messages: { content: string }[] }, table: Record<string, unknown>) => {
    const content = req.messages.map((m) => m.content).join("\n");
    const key = Object.keys(table).find((k) => content.includes(`РЕШЕНИЕ ${k}\n`))!;
    return table[key]!;
  };

  it("appeal reverses the first instance; after a cassation remand only the re-hearing decides", async () => {
    const group = crypto.randomUUID();
    const first = await insertDecision({ marker: "G1", instance: "first", date: "2021-01-10", group });
    const outcomes = { G1: "granted", G2: "denied", G3: "remanded", G4: "partially_granted" };
    const voter = (req: never) => vote(marked(req, outcomes) as string);
    const llm = client([voter, voter, voter], extractReply);
    const deps = { db, registry, llm };

    await extractCard(first.id, deps);
    let cards = await db.select().from(schema.caseCards).where(eq(schema.caseCards.caseGroupId, group));
    expect(cards.map((c) => c.finalOutcome)).toEqual(["granted"]);

    const appeal = await insertDecision({ marker: "G2", instance: "appeal", date: "2021-05-10", group });
    await extractCard(appeal.id, deps);
    const byDecision = async () => {
      cards = await db.select().from(schema.caseCards).where(eq(schema.caseCards.caseGroupId, group));
      return Object.fromEntries(cards.map((c) => [c.decisionId, c]));
    };
    let by = await byDecision();
    expect(by[first.id]).toMatchObject({ outcome: "granted", finalOutcome: "denied", overturned: true });
    expect(by[appeal.id]).toMatchObject({ outcome: "denied", finalOutcome: "denied", overturned: null });

    const cass = await insertDecision({ marker: "G3", instance: "cassation", date: "2021-09-10", group });
    await extractCard(cass.id, deps);
    by = await byDecision();
    // The cassation annulled the appeal ruling, so "denied" is no longer the result of the dispute. Until the
    // re-hearing is in the database the result is unknown and the dispute has no vote.
    expect(by[cass.id]).toMatchObject({ outcome: "remanded", finalOutcome: null });
    expect(by[appeal.id]).toMatchObject({ finalOutcome: null, overturned: true });
    expect(by[first.id]).toMatchObject({ finalOutcome: null, overturned: true });
    expect(await computeFinalOutcome(group, deps)).toBeNull();

    const again = await insertDecision({ marker: "G4", instance: "first", date: "2022-03-10", group });
    await extractCard(again.id, deps);
    by = await byDecision();
    expect(cards.map((c) => c.finalOutcome)).toEqual(Array(4).fill("partially_granted"));
    expect(by[again.id]!.overturned).toBeNull();
  });

  it("a disputed, pending or missing label of the higher instance makes the final outcome unknown", async () => {
    const group = crypto.randomUUID();
    const first = await insertDecision({ marker: "K1", instance: "first", date: "2021-01-10", group });
    const agreed = client([vote("granted"), vote("granted"), vote("granted")]);
    await extractCard(first.id, { db, registry, llm: agreed });
    const finalOf = async (id: string) =>
      (await db.select().from(schema.caseCards).where(eq(schema.caseCards.decisionId, id)))[0]!.finalOutcome;
    expect(await finalOf(first.id)).toBe("granted");

    // the appeal ruling is in the database, but has no card yet
    const appeal = await insertDecision({ marker: "K2", instance: "appeal", date: "2021-05-10", group });
    expect(await computeFinalOutcome(group, { db, registry })).toBeNull();
    expect(await finalOf(first.id)).toBeNull();

    // the council disagrees: the provisional majority must not reach the shares through the lower instance
    const r = await extractCard(appeal.id, { db, registry, llm: client([vote("denied"), vote("denied"), vote("granted")]) });
    expect(r.labelStatus).toBe("disputed");
    expect(await finalOf(first.id)).toBeNull();

    // a lawyer settles it; a rejected card (not a ruling on the merits) leaves the decision to the lower instance
    await db.update(schema.caseCards).set({ labelStatus: "human_verified" }).where(eq(schema.caseCards.id, r.cardId));
    expect(await computeFinalOutcome(group, { db, registry })).toBe("denied");
    await db.update(schema.caseCards).set({ labelStatus: "rejected" }).where(eq(schema.caseCards.id, r.cardId));
    expect(await computeFinalOutcome(group, { db, registry })).toBe("granted");
  });

  it("unknown group: null", async () => {
    expect(await computeFinalOutcome(crypto.randomUUID(), { db, registry })).toBeNull();
  });
});

describe("enqueueReview", () => {
  it("rejects unknown cards", async () => {
    await expect(enqueueReview({ cardId: crypto.randomUUID(), reason: "x" }, { db })).rejects.toThrow(/not found/);
  });
});
