/** A council member that cannot be asked (bad key, no credits, removed model) stops labeling without paying again. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { schema } from "@/core/db";
import { syncPlugins } from "@/core/db/sync-plugins";
import type { ExtractDb } from "@/core/extract";
import { upsertDecision } from "@/core/ingest/practice";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { DbLlmCallLogger, LlmProviderError } from "@/core/llm";
import { MockProvider, createTestClient, testModels, type MockReply } from "@/core/llm/testing";
import { getRegistry } from "@/plugins/registry";
import { createHandlers } from "./jobs";
import { extractMissingCards } from "./tasks";

/** The DB call logger takes the app's shared connection: point it at the test one. */
const testConnection = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("@/core/db", async (original) => ({
  ...(await original<typeof import("@/core/db")>()),
  getDb: () => testConnection.current,
}));

const registry = getRegistry();
const J = "ru";
const D = "civil/housing";
const [m1, m2, m3] = testModels.council as [string, string, string];
const CARDS = 4;

let db: AnyDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  testConnection.current = db;
  await syncPlugins(db as never, registry);
  const body = "Суд, исследовав материалы дела, установил: ответчик выехал из жилого помещения добровольно. ".repeat(10);
  for (let i = 0; i < CARDS; i++) {
    await upsertDecision(
      { externalId: `s${i}`, court: "Тверской районный суд", instance: "first", decisionDate: "2023-01-10", caseNumber: `2-${i}/2022`, text: `${body}${i}`, jurisdiction: J, domain: D },
      { db, registry },
    );
  }
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(schema.caseCards); // review_queue goes with its cards
  await db.delete(schema.llmCalls);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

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
const vote = (outcome: string) => ({ outcome, confidence: 0.9 });
const gone = () => new LlmProviderError(`404 No endpoints found for ${m2}.`, 404, false);

/** A process: its own client over the given replies; `asked` counts the requests per model. */
function startProcess(replies: Record<string, MockReply> = {}, opts: Parameters<typeof createTestClient>[1] = {}) {
  const provider = new MockProvider({
    [testModels.extract]: extractReply,
    [m1]: vote("granted"),
    [m2]: vote("granted"),
    [m3]: vote("granted"),
    ...replies,
  });
  const { llm } = createTestClient(provider, opts);
  return {
    llm,
    deps: { db: db as unknown as ExtractDb, llm, registry },
    asked: (model: string) => provider.requests.filter((r) => r.model === model).length,
  };
}
const run = (p: ReturnType<typeof startProcess>) => extractMissingCards({ jurisdiction: J, domain: D }, p.deps);
const cards = () => db.select().from(schema.caseCards);
const queue = () => db.select().from(schema.reviewQueue);

describe("extract.cards with a removed council model", () => {
  it("stops at the first card and does not pay the other members again on repeats", async () => {
    const p = startProcess({ [m2]: gone() });
    for (let i = 0; i < 5; i++) await expect(run(p)).rejects.toThrow(new RegExp(`${m2}.*LLM_COUNCIL_MODELS`));
    const h = createHandlers({ db, registry, llm: p.llm });
    for (let i = 0; i < 3; i++) await expect(h["extract.cards"]({ jurisdiction: J, domain: D })).rejects.toThrow(m2);

    expect([p.asked(testModels.extract), p.asked(m1), p.asked(m3)]).toEqual([1, 1, 1]);
    expect((await cards()).map((c) => c.labelStatus)).toEqual(["pending"]);
    expect(await queue()).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(m2));
  });

  it("a new process learns of it from llm_calls, and labels everything once the model is fixed", async () => {
    await expect(run(startProcess({ [m2]: gone() }, { logger: new DbLlmCallLogger() }))).rejects.toThrow(m2);

    const again = startProcess({ [m2]: gone() }, { logger: new DbLlmCallLogger() });
    await expect(run(again)).rejects.toThrow(m2);
    expect([again.asked(testModels.extract), again.asked(m1), again.asked(m2), again.asked(m3)]).toEqual([0, 0, 1, 0]);

    const fixed = startProcess({}, { logger: new DbLlmCallLogger() });
    expect(await run(fixed)).toMatchObject({ attempted: CARDS, extracted: CARDS, errors: [] });
    expect(fixed.asked(testModels.extract)).toBe(CARDS - 1); // the pending card is only labeled
    expect((await cards()).map((c) => c.labelStatus)).toEqual(Array(CARDS).fill("agreed"));
  });

  it("models that already disagree still send the card to the lawyers, and the batch stops there", async () => {
    const p = startProcess({ [m2]: gone(), [m3]: vote("denied") });
    await expect(run(p)).rejects.toThrow(m2);
    expect((await cards()).map((c) => c.labelStatus)).toEqual(["disputed"]);
    expect(await queue()).toHaveLength(1);
    expect(p.asked(testModels.extract)).toBe(1);
  });

  it.each([
    [401, "OPENROUTER_API_KEY"],
    [402, "credits"],
    [404, "LLM_EXTRACT_MODEL"],
  ])("%i from the extraction model stops the batch at once", async (status, hint) => {
    const p = startProcess({ [testModels.extract]: new LlmProviderError(`${status} nope`, status, false) });
    await expect(run(p)).rejects.toThrow(hint);
    expect(p.asked(testModels.extract)).toBe(1);
  });

  it("a temporary failure leaves the cards pending and tries every one of them", async () => {
    const p = startProcess({ [m2]: new LlmProviderError("503", 503, true) });
    await expect(run(p)).rejects.toThrow(new RegExp(`all ${CARDS} attempts failed`));
    expect((await cards()).map((c) => c.labelStatus)).toEqual(Array(CARDS).fill("pending"));
    expect(await queue()).toEqual([]);
  });
});
