import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_BODY_BYTES, handleChat } from "@/app/_lib/chat";
import { admitPaid, resetLimits } from "@/app/_lib/limits";
import type { ChatDeps } from "@/core/chat";
import { createTestClient, MockProvider, testModels } from "@/core/llm/testing";
import { handleMcp } from "./api/mcp/server";
import type { McpDeps } from "./api/mcp/tools";

beforeEach(() => {
  resetLimits();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const from = (ip?: string) => new Headers(ip ? { "x-forwarded-for": ip } : {});
const ok = (a: ReturnType<typeof admitPaid>) => "release" in a;

describe("admitPaid", () => {
  it("limits a minute per client, a day for the whole site, 0 = off", () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "2");
    vi.stubEnv("RATE_LIMIT_PER_DAY", "3");
    vi.stubEnv("MAX_CONCURRENT_ANSWERS", "0");
    vi.stubEnv("TRUSTED_IP_HEADER", "x-forwarded-for");
    const now = 1_000_000_000_000;
    const at = (ip: string, t: number) => admitPaid(from(ip), { now: t });
    expect([ok(at("1.1.1.1", now)), ok(at("1.1.1.1", now)), ok(at("1.1.1.1", now))]).toEqual([true, true, false]);
    // the last address is the one the proxy added; a forged first one does not help
    expect(ok(at("9.9.9.9, 1.1.1.1", now))).toBe(false);
    expect(ok(at("2.2.2.2", now))).toBe(true);
    const day = at("3.3.3.3", now + 61_000) as { response: Response };
    expect(day.response.status).toBe(429);
    expect(Number(day.response.headers.get("retry-after"))).toBeGreaterThan(3600);
    expect(ok(at("3.3.3.3", now + 86_400_000))).toBe(true);
  });

  it("detailed reports have their own daily cap; a refusal uses up no counter", () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "0");
    vi.stubEnv("RATE_LIMIT_PER_DAY", "4");
    vi.stubEnv("RATE_LIMIT_REPORTS_PER_DAY", "2");
    const now = 1_000_000_000_000;
    const at = (reports: number, cost = 1, t = now) => admitPaid(from(), { reports, cost, holds: false, now: t });
    expect(ok(at(1))).toBe(true);
    expect(ok(at(2, 2))).toBe(false); // a batch over the cap is refused as a whole
    expect(ok(at(1))).toBe(true);
    const refused = at(1) as { response: Response };
    expect(refused.response.status).toBe(429);
    expect(Number(refused.response.headers.get("retry-after"))).toBe(86_400);
    // two of the four common requests are left, so the refusals took none
    expect([ok(at(0)), ok(at(0)), ok(at(0))]).toEqual([true, true, false]);
    expect(ok(at(1, 1, now + 86_400_000))).toBe(true);
  });

  it("20 reports a day by default, 0 = no limit", () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "0");
    const report = () => ok(admitPaid(from(), { reports: 1, holds: false }));
    expect(Array.from({ length: 21 }, report).filter(Boolean)).toHaveLength(20);
    vi.stubEnv("RATE_LIMIT_REPORTS_PER_DAY", "0");
    expect(report()).toBe(true);
  });

  it("does not believe proxy headers unless told to", () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "1");
    expect(ok(admitPaid(from("1.1.1.1")))).toBe(true);
    expect(ok(admitPaid(from("2.2.2.2")))).toBe(false);
  });

  it("a slot is released once", () => {
    vi.stubEnv("MAX_CONCURRENT_ANSWERS", "1");
    const a = admitPaid(from()) as { release: () => void };
    expect(ok(admitPaid(from()))).toBe(false);
    a.release();
    a.release();
    expect(ok(admitPaid(from()))).toBe(true);
    expect(ok(admitPaid(from()))).toBe(false);
  });
});

describe("POST /api/chat", () => {
  const ask = (body: unknown, deps: ChatDeps) =>
    handleChat(new Request("http://t/api/chat", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), deps);
  const question = { question: "Можно ли уточнить границы участка?", domain: "civil/land" };
  const mock = () => {
    const provider = new MockProvider({
      [testModels.synth]: "Ответ по закону.",
      [testModels.decision]: { search_query: "границы участка", norms: [] },
    });
    const empty = { cases: [], norms: [], decisions: 0, decisionTexts: new Map(), normTexts: new Map() };
    const deps: ChatDeps = { llm: createTestClient(provider).llm, acts: [], gather: async () => empty as never };
    return { provider, deps };
  };

  it("streams the answer, then 429 with a Russian message; the model is not called again", async () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "1");
    const { provider, deps } = mock();
    const first = await ask(question, deps);
    expect(first.headers.get("content-type")).toContain("text/event-stream");
    expect(await first.text()).toContain('"type":"final"');
    const calls = provider.requests.length;
    const second = await ask(question, deps);
    expect(second.status).toBe(429);
    expect((await second.json()).message).toContain("Слишком много вопросов");
    expect(provider.requests.length).toBe(calls);
  });

  it("429 while the allowed number of answers is running; the place is freed afterwards", async () => {
    vi.stubEnv("MAX_CONCURRENT_ANSWERS", "1");
    const { deps } = mock();
    let fail = (_: Error) => {};
    const running = await ask(question, { ...deps, gather: () => new Promise<never>((_, reject) => (fail = reject)) });
    const refused = await ask(question, deps);
    expect(refused.status).toBe(429);
    expect((await refused.json()).message).toContain("слишком много ответов");
    await new Promise((r) => setTimeout(r, 20));
    fail(new Error("aborted"));
    expect(await running.text()).toContain('"type":"error"');
    expect((await ask(question, deps)).status).toBe(200);
  });

  it("a reader who leaves stops the paid work", async () => {
    const { deps } = mock();
    let signal: AbortSignal | undefined;
    const llm = Object.create(deps.llm!) as NonNullable<ChatDeps["llm"]>;
    llm.streamText = ((req: { signal?: AbortSignal }) => {
      signal = req.signal;
      return new Promise((_, reject) => req.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    }) as never;
    const running = await ask(question, { ...deps, llm });
    await vi.waitFor(() => expect(signal).toBeDefined());
    await running.body!.cancel();
    expect(signal!.aborted).toBe(true);
  });

  it("413 for a big body, 400 for a bad one; neither uses the limit up", async () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "1");
    const { provider, deps } = mock();
    const big = await ask({ ...question, history: [{ role: "user", content: "я".repeat(MAX_CHAT_BODY_BYTES / 2) }] }, deps);
    expect(big.status).toBe(413);
    expect((await big.json()).message).toContain("слишком большой");
    expect((await ask("{oops", deps)).status).toBe(400);
    const long = await ask({ question: "я".repeat(4001) }, deps);
    expect(long.status).toBe(400);
    expect((await long.json()).message).toContain("4000");
    expect(provider.requests).toHaveLength(0);
    expect((await ask(question, deps)).status).toBe(200);
  });
});

describe("POST /api/mcp", () => {
  const call = (name: string, args: unknown, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const send = (body: unknown, deps: McpDeps = {}) =>
    handleMcp(
      new Request("http://t/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      deps,
    );
  const search = { query: "сервитут", jurisdiction: "ru", domain: "civil/land" };

  it("a database error reaches the client without SQL and parameters", async () => {
    const failing = () => {
      throw new Error('Failed query: select "id" from "decisions" where court = $1 params: Омский суд');
    };
    const db = new Proxy({}, { get: () => failing }) as never;
    for (const body of [call("get_case", { case_id: crypto.randomUUID() }), call("search_cases", search)]) {
      const text = await (await send(body, { db })).text();
      expect(text).toContain('"isError":true');
      expect(text).toContain("Не удалось выполнить запрос");
      expect(text).not.toMatch(/select|decisions|Омский/);
    }
  });

  it("paid calls in a batch are counted one by one; listing tools is free", async () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "2");
    expect((await send([1, 2, 3].map((id) => call("search_cases", search, id)))).status).toBe(429);
    for (let i = 0; i < 5; i++) expect((await send({ jsonrpc: "2.0", id: i, method: "tools/list" })).status).toBe(200);
  });

  it("413 for a big body, 400 for malformed JSON", async () => {
    expect((await send("x".repeat(101 * 1024))).status).toBe(413);
    expect((await send("{oops")).status).toBe(400);
  });
});
