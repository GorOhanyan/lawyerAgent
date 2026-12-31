import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSession } from "@/app/_lib/access";
import { D, J, seedCards, type Seed } from "@/core/analytics/fixtures";
import { schema } from "@/core/db";
import { resolveReviewAction } from "./review/actions";

const ctx = vi.hoisted(() => ({ db: undefined as unknown, cookie: undefined as string | undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (ctx.cookie ? { value: ctx.cookie } : undefined) }) }));
vi.mock("@/app/_lib/review", async (original) => {
  const actual = await original<typeof import("@/app/_lib/review")>();
  return { ...actual, resolveReviewItem: (args: Parameters<typeof actual.resolveReviewItem>[0]) => actual.resolveReviewItem(args, { db: ctx.db as never }) };
});

let seed: Seed;
let itemId: string;
beforeAll(async () => {
  seed = await seedCards();
  ctx.db = seed.db;
  const [row] = await seed.db
    .insert(schema.reviewQueue)
    .values({ jurisdiction: J, domain: D, cardId: seed.cards.g7!, reason: "outcome_disagreement", payload: { votes: [], provisionalOutcome: "denied" } })
    .returning();
  itemId = row!.id;
}, 60_000);
afterAll(() => seed.close());
afterEach(() => {
  vi.unstubAllEnvs();
  ctx.cookie = undefined;
});

const confirm = () => {
  const form = new FormData();
  form.set("itemId", itemId);
  form.set("intent", "confirm");
  form.set("outcome", "granted");
  return resolveReviewAction(null, form);
};
const snapshot = async () => ({
  item: (await seed.db.select().from(schema.reviewQueue).where(eq(schema.reviewQueue.id, itemId)))[0],
  card: (await seed.db.select().from(schema.caseCards).where(eq(schema.caseCards.id, seed.cards.g7!)))[0],
});

describe("/review server action", () => {
  it("changes nothing without access", async () => {
    const before = await snapshot();
    vi.stubEnv("APP_PASSWORD", "");
    vi.stubEnv("REVIEW_WITHOUT_PASSWORD", "");
    expect(await confirm()).toMatchObject({ ok: false, message: "Изменение разметки выключено" });
    // the password wins over the local permission
    vi.stubEnv("APP_PASSWORD", "long password");
    vi.stubEnv("REVIEW_WITHOUT_PASSWORD", "true");
    expect(await confirm()).toMatchObject({ ok: false, message: "Нужен вход по паролю" });
    ctx.cookie = `9999999999.${"A".repeat(43)}`;
    expect(await confirm()).toMatchObject({ ok: false, message: "Нужен вход по паролю" });
    expect(await snapshot()).toEqual(before);
  });

  it("works with a session", async () => {
    vi.stubEnv("APP_PASSWORD", "long password");
    ctx.cookie = createSession();
    expect(await confirm()).toMatchObject({ ok: true });
    expect((await snapshot()).item).toMatchObject({ status: "resolved" });
  });
});
