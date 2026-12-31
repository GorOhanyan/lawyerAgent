import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { LlmClient } from "./client";
import { MemoryLlmCallLogger } from "./logging";
import { OpenRouterDecisionsProvider, OpenRouterProvider } from "./openrouter";
import { testModels } from "./testing";
import { LlmProviderError } from "./types";

interface Seen {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const completion = (content: string, extra: object = {}) =>
  new Response(
    JSON.stringify({
      id: "gen-1",
      model: "vendor/real-model",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, cost: 0.00042 },
      ...extra,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
const errorResponse = (status: number) =>
  new Response(JSON.stringify({ error: { message: `status ${status}` } }), { status, headers: { "content-type": "application/json" } });

/** Fake fetch answering from a script; records every request. */
function fakeFetch(script: (Response | Error)[]) {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input instanceof Request ? input.url : input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    const next = script.length > 1 ? script.shift()! : script[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  }) as unknown as typeof fetch;
  return { f, seen };
}

const env = { key: process.env.OPENROUTER_API_KEY, url: process.env.OPENROUTER_BASE_URL };
afterEach(() => {
  if (env.key === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = env.key;
  if (env.url === undefined) delete process.env.OPENROUTER_BASE_URL;
  else process.env.OPENROUTER_BASE_URL = env.url;
});

describe("OpenRouterProvider (fake fetch)", () => {
  const req = { model: "vendor/m", messages: [{ role: "user" as const, content: "hi" }], maxTokens: 50, temperature: 0 };

  it("sends the bearer key, attribution headers and the OpenRouter body; maps the result and cost", async () => {
    const { f, seen } = fakeFetch([completion("hello")]);
    const p = new OpenRouterProvider({ apiKey: "sk-test", baseURL: "https://or.test/api/v1", appUrl: "https://app.test", appName: "lawyerAI-test", fetch: f });
    const res = await p.complete({
      ...req,
      jsonSchema: { name: "answer", schema: { type: "object", properties: { a: { type: "string" } } } },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://or.test/api/v1/chat/completions");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer sk-test");
    expect(seen[0]!.headers.get("http-referer")).toBe("https://app.test");
    expect(seen[0]!.headers.get("x-title")).toBe("lawyerAI-test");
    expect(seen[0]!.body).toMatchObject({
      model: "vendor/m",
      max_tokens: 50,
      temperature: 0,
      usage: { include: true },
      response_format: { type: "json_schema", json_schema: { name: "answer", strict: true } },
    });
    expect(res).toEqual({
      text: "hello",
      model: "vendor/real-model",
      finishReason: "stop",
      requestId: "gen-1",
      usage: { inputTokens: 11, outputTokens: 7, costUsd: 0.00042 },
    });
  });

  it("takes the key and base URL from the environment; refuses to start without a key", async () => {
    process.env.OPENROUTER_API_KEY = "sk-env";
    process.env.OPENROUTER_BASE_URL = "https://env.test/v1";
    const { f, seen } = fakeFetch([completion("x")]);
    await new OpenRouterProvider({ fetch: f }).complete(req);
    expect(seen[0]!.url).toBe("https://env.test/v1/chat/completions");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer sk-env");

    delete process.env.OPENROUTER_API_KEY;
    expect(() => new OpenRouterProvider()).toThrow(/OPENROUTER_API_KEY/);
  });

  it("omits response_format without a schema and tolerates missing usage/cost", async () => {
    const { f, seen } = fakeFetch([completion("x", { usage: undefined })]);
    const res = await new OpenRouterProvider({ apiKey: "k", fetch: f }).complete(req);
    expect(seen[0]!.body).not.toHaveProperty("response_format");
    expect(res.usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null });
  });

  it.each([
    [429, true],
    [500, true],
    [503, true],
    [408, true],
    [400, false],
    [401, false],
    [404, false],
  ])("HTTP %i -> LlmProviderError(retryable=%s); the SDK itself never retries", async (status, retryable) => {
    const { f, seen } = fakeFetch([errorResponse(status)]);
    const err = await new OpenRouterProvider({ apiKey: "k", fetch: f }).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmProviderError);
    expect(err).toMatchObject({ status, retryable });
    expect(seen).toHaveLength(1); // maxRetries: 0 - retries belong to LlmClient (one llm_calls row per attempt)
  });

  it("network failures are retryable provider errors", async () => {
    const { f } = fakeFetch([new TypeError("fetch failed")]);
    const err = await new OpenRouterProvider({ apiKey: "k", fetch: f }).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmProviderError);
    expect(err).toMatchObject({ retryable: true });
  });
});

describe("LlmClient over OpenRouterProvider: retry", () => {
  const mk = (script: (Response | Error)[], attempts = 3) => {
    const { f, seen } = fakeFetch(script);
    const logger = new MemoryLlmCallLogger();
    const llm = new LlmClient({
      provider: new OpenRouterProvider({ apiKey: "sk-retry", fetch: f }),
      models: testModels,
      logger,
      sleep: async () => {},
      retry: { attempts, baseDelayMs: 1, maxDelayMs: 1 },
    });
    return { llm, seen, logger };
  };
  const ask = (llm: LlmClient) => llm.generateObject({ role: "extract", schema: z.object({ ok: z.boolean() }), prompt: "x", purpose: "t" });

  it("retries 429/5xx and network errors, keeps the auth header on every attempt, logs every attempt", async () => {
    const { llm, seen, logger } = mk([errorResponse(429), new TypeError("fetch failed"), errorResponse(502), completion('{"ok":true}')], 4);
    const r = await ask(llm);
    expect(r.data).toEqual({ ok: true });
    expect(seen).toHaveLength(4);
    expect(seen.every((s) => s.headers.get("authorization") === "Bearer sk-retry")).toBe(true);
    expect(logger.records).toHaveLength(4);
    expect(logger.records.at(-1)).toMatchObject({ costUsd: 0.00042 });
  });

  it("does not retry a 401 (bad key) and gives up after the last attempt on a persistent 503", async () => {
    const auth = mk([errorResponse(401), completion('{"ok":true}')]);
    await expect(ask(auth.llm)).rejects.toThrow();
    expect(auth.seen).toHaveLength(1);

    const down = mk([errorResponse(503)], 3);
    await expect(ask(down.llm)).rejects.toThrow();
    expect(down.seen).toHaveLength(3);
  });
});

describe("OpenRouterDecisionsProvider (fake fetch)", () => {
  it("sends the bearer key and maps choice answers; non-2xx is a typed error", async () => {
    const seen: { headers: Headers; body: Record<string, unknown> }[] = [];
    const ok = (async (_u: string, init: RequestInit) => {
      seen.push({ headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ answers: { q: { choice: "b", confidence: 0.7 } }, usage: { cost: 0.1 } }));
    }) as unknown as typeof fetch;
    const dp = new OpenRouterDecisionsProvider("https://d.test/x", "sk-dec", ok);
    const r = await dp.decide({ model: "m", question: { type: "choice", question: "?", options: [{ value: "a" }, { value: "b" }] }, content: "c" });
    expect(r).toMatchObject({ answer: "b", p: 0.7 });
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer sk-dec");

    const bad = (async () => new Response("nope", { status: 429 })) as unknown as typeof fetch;
    const err = await new OpenRouterDecisionsProvider("https://d.test/x", "k", bad)
      .decide({ model: "m", question: { type: "yes_no", question: "?" }, content: "c" })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 429, retryable: true });
  });
});
