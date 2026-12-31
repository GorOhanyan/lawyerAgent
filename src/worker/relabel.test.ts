/** Cards whose labeling was interrupted (pending) and provider outages during the council vote. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq, inArray } from "drizzle-orm";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import { extractCard, type ExtractDb } from "@/core/extract";
import { upsertDecision } from "@/core/ingest/practice";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { LlmProviderError } from "@/core/llm";
import { MockProvider, createTestClient, testModels, type MockReply } from "@/core/llm/testing";
import { getRegistry } from "@/plugins/registry";
import { createHandlers } from "./jobs";
import { extractMissingCards } from "./tasks";

const registry = getRegistry();
const J = "ru";
const D = "civil/housing";
const [m1, m2, m3] = testModels.council as [string, string, string];

let db: AnyDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await syncPlugins(db as never, registry);
});
afterAll(() => close());

const extractReply = {
  topics: [],
  summary: "Наймодатель просит признать ответчика утратившим право пользования. Суд иск удовлетворил.",
  claims: ["признать утратившим право пользования жилым помещением"],
  factors: [],
  provisions: [],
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
const granted = { outcome: "granted", confidence: 0.9 };

const setup = (over: Record<string, MockReply> = {}) => {
  const provider = new MockProvider({ [testModels.extract]: extractReply, [m1]: granted, [m2]: granted, [m3]: granted, ...over });
  const { llm } = createTestClient(provider);
  return { provider, llm, deps: { db: db as unknown as ExtractDb, llm, registry } };
};

let n = 0;
const mkDecision = async () => {
  n++;
  const text = `РЕШЕНИЕ ${n}. Суд установил: ответчик выехал из жилого помещения добровольно. `.repeat(10);
  const { id } = await upsertDecision(
    { externalId: `r${n}`, court: "Тверской районный суд", instance: "first", decisionDate: "2023-01-10", caseNumber: `2-${n}/2022`, text, jurisdiction: J, domain: D },
    { db, registry },
  );
  return id;
};
const card = async (decisionId: string) => (await db.select().from(schema.caseCards).where(eq(schema.caseCards.decisionId, decisionId)))[0]!;
const reviewCount = async (cardId: string) =>
  (await db.select({ n: count() }).from(schema.reviewQueue).where(eq(schema.reviewQueue.cardId, cardId)))[0]!.n;

describe("pending cards are labeled by the next run", () => {
  it("labels the stored card without paying for extraction again", async () => {
    const decisionId = await mkDecision();
    await extractCard(decisionId, setup().deps);
    await db.update(schema.caseCards).set({ labelStatus: "pending", outcome: null, labelerVotes: [] }).where(eq(schema.caseCards.decisionId, decisionId));

    const { deps, provider } = setup();
    expect(await extractMissingCards({ jurisdiction: J, domain: D }, deps)).toMatchObject({ attempted: 1, extracted: 1, errors: [] });
    expect(await card(decisionId)).toMatchObject({ labelStatus: "agreed", outcome: "granted" });
    expect(provider.requests.map((r) => r.model).sort()).toEqual([m1, m2, m3]);
    expect(await extractMissingCards({ jurisdiction: J, domain: D }, deps)).toMatchObject({ attempted: 0 });
  });
});

describe("a provider outage is not a disagreement", () => {
  it.each([
    ["rate limit", new LlmProviderError("429 Too Many Requests", 429, true), /unavailable/i],
    ["network", new LlmProviderError("fetch failed", undefined, true), /unavailable/i],
    ["no credits", new LlmProviderError("402 Insufficient credits", 402, false), /no credits for model/],
  ])("%s: the card stays pending, the lawyers' queue stays empty, a later run labels it", async (_name, error, reported) => {
    const decisionId = await mkDecision();
    const down = setup({ [m2]: error });
    const run = await extractMissingCards({ jurisdiction: J, domain: D }, down.deps).catch((e: Error) => e);
    expect(String(run instanceof Error ? run : run.errors[0]?.error)).toMatch(reported);
    const pending = await card(decisionId);
    expect(pending.labelStatus).toBe("pending");
    expect(await reviewCount(pending.id)).toBe(0);

    await extractMissingCards({ jurisdiction: J, domain: D }, setup().deps);
    expect((await card(decisionId)).labelStatus).toBe("agreed");
    expect(await reviewCount(pending.id)).toBe(0);
  });

  it("a card extracted anew during an outage no longer decides its dispute", async () => {
    const [lower, higher] = [await mkDecision(), await mkDecision()];
    await db.update(schema.decisions).set({ caseGroupId: lower }).where(inArray(schema.decisions.id, [lower, higher]));
    await db.update(schema.decisions).set({ instance: "appeal", decisionDate: "2023-06-01" }).where(eq(schema.decisions.id, higher));
    await extractCard(lower, setup().deps);
    await extractCard(higher, setup().deps);
    expect((await card(lower)).finalOutcome).toBe("granted");

    const down = setup({ [m1]: new LlmProviderError("503", 503, true), [m2]: new LlmProviderError("503", 503, true) });
    await expect(extractCard(higher, down.deps)).rejects.toThrow(/unavailable/i);
    expect(await card(higher)).toMatchObject({ labelStatus: "pending", outcome: null, finalOutcome: null });
    expect((await card(lower)).finalOutcome).toBeNull();
    expect(await reviewCount((await card(higher)).id)).toBe(0);

    await extractMissingCards({ jurisdiction: J, domain: D }, setup().deps);
    expect((await card(lower)).finalOutcome).toBe("granted");
  });

  it("the extract.cards job is retried when some decisions could not be labeled", async () => {
    const first = await mkDecision();
    const second = await mkDecision();
    let calls = 0;
    const { llm } = setup({
      [m2]: () => {
        // fails through every attempt of the first call, so this one card is left unlabeled
        if (++calls <= 3) throw new LlmProviderError("503", 503, true);
        return granted;
      },
    });
    const h = createHandlers({ db, registry, llm });
    const statuses = async () => [(await card(first)).labelStatus, (await card(second)).labelStatus].sort();
    await expect(h["extract.cards"]({ jurisdiction: J, domain: D })).rejects.toThrow(/unavailable/i);
    expect(await statuses()).toEqual(["agreed", "pending"]);
    await h["extract.cards"]({ jurisdiction: J, domain: D });
    expect(await statuses()).toEqual(["agreed", "agreed"]);
  });

  it("a real disagreement still goes to review, even if another member is down", async () => {
    const decisionId = await mkDecision();
    const { deps } = setup({ [m2]: { outcome: "denied", confidence: 0.9 }, [m3]: new LlmProviderError("503", 503, true) });
    await extractMissingCards({ jurisdiction: J, domain: D }, deps);
    const c = await card(decisionId);
    expect(c.labelStatus).toBe("disputed");
    expect(await reviewCount(c.id)).toBe(1);
  });
});
