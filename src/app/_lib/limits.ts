/**
 * In-memory limits of one Node process: paid requests per minute (per client) and per day (whole site), new detailed
 * reports per day (whole site), answers running at the same time, wrong passwords. A restart resets them; several
 * processes count separately.
 */
import { jsonError } from "./http";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_FAILURES_PER_MINUTE = 10;
const PRUNE_ABOVE = 5_000;

interface State {
  /** Timestamps of the last minute. */
  recent: Map<string, number[]>;
  day: { start: number; count: number; reports: number };
  active: number;
}

// The middleware and every route are separate bundles of one process: module variables would not be shared.
const KEY = Symbol.for("lawyerai.limits");
const store = globalThis as unknown as Record<symbol, State | undefined>;
const state = (): State => (store[KEY] ??= { recent: new Map(), day: { start: 0, count: 0, reports: 0 }, active: 0 });

/** For tests. */
export function resetLimits(): void {
  store[KEY] = undefined;
}

/** Non-negative integer from env; 0 switches the limit off. */
function limitFrom(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const n = raw ? Number(raw) : fallback;
  const value = Number.isInteger(n) && n >= 0 ? n : fallback;
  return value === 0 ? Infinity : value;
}

/**
 * Next.js does not tell a real address from a forged X-Forwarded-For, so without TRUSTED_IP_HEADER everybody shares one
 * limit. In a list the last address is used: it is the one the nearest proxy added.
 */
export function clientKey(headers: Headers): string {
  const name = process.env.TRUSTED_IP_HEADER?.trim();
  const ip = name ? headers.get(name)?.split(",").at(-1)?.trim() : undefined;
  return ip ? ip.slice(0, 64) : "all";
}

function recentOf(key: string, now: number): number[] {
  const { recent } = state();
  if (recent.size > PRUNE_ABOVE) for (const [k, times] of recent) if (times.at(-1)! <= now - MINUTE) recent.delete(k);
  return (recent.get(key) ?? []).filter((t) => t > now - MINUTE);
}

const failures = (client: string) => `login:${client}`;
export const isThrottled = (client: string, now = Date.now()): boolean => recentOf(failures(client), now).length >= MAX_FAILURES_PER_MINUTE;
export function recordFailure(client: string, now = Date.now()): void {
  state().recent.set(failures(client), [...recentOf(failures(client), now), now]);
}

export type Admission = { release: () => void } | { response: Response };

/**
 * Admits `cost` paid operations or returns the ready 429 (a refused request uses nothing up). With `holds` the operation
 * takes a slot of MAX_CONCURRENT_ANSWERS until `release()`. `reports` of the operations start a new detailed report.
 */
export function admitPaid(
  headers: Headers,
  { cost = 1, reports = 0, holds = true, now = Date.now() }: { cost?: number; reports?: number; holds?: boolean; now?: number } = {},
): Admission {
  const s = state();
  const refuse = (message: string, retryAfterMs: number): Admission => ({
    response: jsonError(429, "rate_limited", message, { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) }),
  });

  if (holds && s.active + cost > limitFrom("MAX_CONCURRENT_ANSWERS", 4)) return refuse("Сейчас готовится слишком много ответов. Повторите через несколько секунд.", 10_000);

  const key = `paid:${clientKey(headers)}`;
  const recent = recentOf(key, now);
  if (recent.length + cost > limitFrom("RATE_LIMIT_PER_MINUTE", 10)) return refuse("Слишком много вопросов подряд. Подождите минуту и повторите.", (recent[0] ?? now) + MINUTE - now);

  if (now - s.day.start >= DAY) s.day = { start: now, count: 0, reports: 0 };
  if (s.day.count + cost > limitFrom("RATE_LIMIT_PER_DAY", 300)) return refuse("Дневной лимит вопросов на сайте исчерпан. Попробуйте завтра.", s.day.start + DAY - now);
  if (reports > 0 && s.day.reports + reports > limitFrom("RATE_LIMIT_REPORTS_PER_DAY", 20)) {
    return refuse("Дневной лимит подробных справок на сайте исчерпан. Быстрый чат по-прежнему работает: задайте вопрос там, а справку закажите завтра.", s.day.start + DAY - now);
  }

  s.recent.set(key, [...recent, ...Array<number>(cost).fill(now)]);
  s.day.count += cost;
  s.day.reports += reports;
  if (!holds) return { release: () => {} };
  s.active += cost;
  let held = true;
  return {
    release: () => {
      if (held) s.active -= cost;
      held = false;
    },
  };
}
