import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_SECONDS, createSession, serve, validSession } from "@/app/_lib/access";
import { resetLimits } from "@/app/_lib/limits";
import { middleware } from "@/middleware";
import { POST as chatRoute } from "./api/chat/route";
import { POST as mcpRoute } from "./api/mcp/route";
import { GET as statusRoute } from "./api/queries/[id]/status/route";
import { POST as queryRoute } from "./api/query/route";

const PASSWORD = "correct horse battery staple";
const post = (path: string, headers: Record<string, string> = {}) => new Request(`http://t${path}`, { method: "POST", headers, body: "{}" });
const visit = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) => middleware(new NextRequest(`http://t${path}`, init));

beforeEach(() => {
  resetLimits();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("site password", () => {
  beforeEach(() => void vi.stubEnv("APP_PASSWORD", PASSWORD));

  it("401 with a Russian message on every API route, also when the middleware is bypassed", async () => {
    const params = { params: Promise.resolve({ id: crypto.randomUUID() }) };
    const answers = [
      await chatRoute(post("/api/chat")),
      await queryRoute(post("/api/query")),
      await mcpRoute(post("/api/mcp")),
      await statusRoute(new Request("http://t/api/queries/x/status"), params),
      visit("/api/chat", { method: "POST" }),
      visit("/api/reports/x"),
    ];
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect((await res.json()).message).toContain("Нужен вход по паролю");
    }
  });

  it("the password as a Bearer token and the session cookie open the API; health stays public", () => {
    expect(visit("/api/mcp", { method: "POST", headers: { authorization: `Bearer ${PASSWORD}` } }).status).toBe(200);
    expect(visit("/api/chat", { method: "POST", headers: { cookie: `a=1; lawyerai_session=${createSession()}` } }).status).toBe(200);
    expect(visit("/api/health").status).toBe(200);
    expect(visit("/api/healthx").status).toBe(401);
  });

  it("pages redirect to /login and remember where to return", () => {
    const res = visit("/cases?q=1");
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect(to.pathname).toBe("/login");
    expect(to.searchParams.get("next")).toBe("/cases?q=1");
    expect(visit("/login").status).toBe(200);
    expect(visit("/cases", { headers: { cookie: `lawyerai_session=${createSession()}` } }).status).toBe(200);
  });

  it("a session is refused when forged, expired or signed with an older password", () => {
    const session = createSession();
    const [expires, mac] = session.split(".") as [string, string];
    expect(validSession(session)).toBe(true);
    expect(validSession(`${Number(expires) + 1}.${mac}`)).toBe(false);
    expect(validSession(session, Date.now() + (SESSION_SECONDS + 1) * 1000)).toBe(false);
    expect(validSession(undefined)).toBe(false);
    vi.stubEnv("APP_PASSWORD", "another password");
    expect(validSession(session)).toBe(false);
  });

  it("guessing the token is cut off with 429", () => {
    const attempt = (token: string) => visit("/api/chat", { method: "POST", headers: { authorization: `Bearer ${token}` } }).status;
    for (let i = 0; i < 10; i++) expect(attempt(`guess-${i}`)).toBe(401);
    expect(attempt("guess-10")).toBe(429);
    expect(attempt(PASSWORD)).toBe(429);
  });
});

describe("without a password", () => {
  beforeEach(() => void vi.stubEnv("APP_PASSWORD", ""));

  it("the site is open, but another site cannot post to the API through the browser", () => {
    expect(visit("/cases").status).toBe(200);
    expect(visit("/api/chat", { method: "POST", headers: { "sec-fetch-site": "same-origin" } }).status).toBe(200);
    expect(visit("/api/chat", { method: "POST" }).status).toBe(200);
    expect(visit("/api/chat", { method: "POST", headers: { "sec-fetch-site": "cross-site" } }).status).toBe(403);
  });

  it("pages get a CSP with a fresh nonce", () => {
    const csp = () => visit("/").headers.get("content-security-policy")!;
    expect(csp()).toMatch(/script-src 'self' 'nonce-[^']+'(;|$)/);
    expect(csp()).toContain("frame-ancestors 'none'");
    expect(csp()).not.toBe(csp());
  });

  it("an unexpected route failure is answered without details", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await serve(new Request("http://t/api/x"), "GET /api/x", async () => {
      throw new Error("Failed query: internal details");
    });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("Failed query");
  });
});
