/**
 * Who may use the site. APP_PASSWORD set: every page needs the signed session cookie from /login, API and MCP also
 * accept `Authorization: Bearer <APP_PASSWORD>`. Not set: the site is open (local work), but changing the markup at
 * /review needs an explicit REVIEW_WITHOUT_PASSWORD=true.
 *
 * "Only from localhost" is deliberately not an option: behind a tunnel every request comes from localhost.
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { jsonError } from "./http";
import { clientKey, isThrottled, recordFailure } from "./limits";

export const SESSION_COOKIE = "lawyerai_session";
export const SESSION_SECONDS = 30 * 24 * 60 * 60;
export const LOGIN_REQUIRED_MESSAGE = "Нужен вход по паролю. Откройте страницу /login и повторите.";
export const TOO_MANY_FAILURES_MESSAGE = "Слишком много неверных попыток входа. Подождите минуту.";

/** Read on every call: the image is built without the variable and gets it at start. */
const sitePassword = (): string | null => process.env.APP_PASSWORD?.trim() || null;

export const passwordRequired = (): boolean => sitePassword() !== null;

let derived: { password: string; key: Buffer } | undefined;
/** Slow KDF, so a leaked cookie cannot be used to guess the password quickly. A new password ends all sessions. */
function signingKey(password: string): Buffer {
  if (derived?.password !== password) derived = { password, key: scryptSync(password, "lawyerai.session.v1", 32) };
  return derived.key;
}

const compareKey = randomBytes(32);
/** Constant-time comparison that does not reveal the length either. */
function sameText(a: string, b: string): boolean {
  const digest = (s: string) => createHmac("sha256", compareKey).update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function checkPassword(input: string): boolean {
  const password = sitePassword();
  return password !== null && sameText(input.trim(), password);
}

const sign = (expires: string, password: string) => createHmac("sha256", signingKey(password)).update(`session:${expires}`).digest("base64url");

export function createSession(now = Date.now()): string {
  const password = sitePassword();
  if (!password) throw new Error("createSession: APP_PASSWORD is not set");
  const expires = String(Math.floor(now / 1000) + SESSION_SECONDS);
  return `${expires}.${sign(expires, password)}`;
}

export function validSession(value: string | undefined, now = Date.now()): boolean {
  const password = sitePassword();
  const m = /^(\d{1,12})\.([\w-]{43})$/.exec(value ?? "");
  if (!password || !m) return false;
  return Number(m[1]) * 1000 > now && sameText(m[2]!, sign(m[1]!, password));
}

function cookieOf(headers: Headers, name: string): string | undefined {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

export type Access = "ok" | "denied" | "throttled";

export function checkAccess(headers: Headers): Access {
  if (!passwordRequired() || validSession(cookieOf(headers, SESSION_COOKIE))) return "ok";
  const token = /^Bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  if (!token) return "denied";
  const client = clientKey(headers);
  if (isThrottled(client)) return "throttled";
  if (checkPassword(token)) return "ok";
  recordFailure(client);
  return "denied";
}

/** 401 / 429 answer for an API request without access; null = go on. */
export function denyAccess(headers: Headers): Response | null {
  const access = checkAccess(headers);
  if (access === "ok") return null;
  if (access === "throttled") return jsonError(429, "too_many_attempts", TOO_MANY_FAILURES_MESSAGE, { "retry-after": "60" });
  return jsonError(401, "unauthorized", LOGIN_REQUIRED_MESSAGE, { "www-authenticate": 'Bearer realm="lawyerAI"' });
}

/** Wraps a route: access first, then the handler; an unexpected failure is logged and answered without details. */
export async function serve(req: Request, name: string, handler: () => Promise<Response>): Promise<Response> {
  const denied = denyAccess(req.headers);
  if (denied) return denied;
  try {
    return await handler();
  } catch (e) {
    console.error(`${name} failed`, e);
    return jsonError(500, "internal", "Внутренняя ошибка сервера. Повторите запрос позже.");
  }
}

/** Changing the markup: a session when the password is set, otherwise only with the explicit permission. */
export function reviewAccess(session: string | undefined): "ok" | "login" | "closed" {
  if (passwordRequired()) return validSession(session) ? "ok" : "login";
  return process.env.REVIEW_WITHOUT_PASSWORD?.trim().toLowerCase() === "true" ? "ok" : "closed";
}
