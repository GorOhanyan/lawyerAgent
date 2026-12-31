/**
 * Polite HTTP client for public court-practice sites (sudact.ru, sudrf.ru, kad.arbitr.ru).
 * - off by default: PRACTICE_<ID>_ENABLED=true is required (the operator confirms the site's ToS);
 * - requests of one client are serialized with a minimal interval (PRACTICE_HTTP_MIN_INTERVAL_MS, default 2000);
 * - retries 429/5xx with Retry-After / backoff; per-request timeout; identifying User-Agent.
 * `fetchImpl`, `sleep` and `now` are injectable so tests never touch the network.
 */

export class SourceDisabledError extends Error {
  constructor(id: string, envVar: string) {
    super(`Practice source "${id}" is disabled: set ${envVar}=true after checking the site's terms of use`);
    this.name = "SourceDisabledError";
  }
}

export interface HttpClientOptions {
  id: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxAttempts?: number;
  timeoutMs?: number;
}

export interface HttpResponse {
  bytes: Uint8Array;
  contentType: string;
  url: string;
}

export interface HttpRequestOptions {
  signal?: AbortSignal;
  method?: "GET" | "POST";
  body?: string;
  headers?: Record<string, string>;
}

export interface HttpClient {
  readonly envVar: string;
  enabled(): boolean;
  /** Throws SourceDisabledError unless the env switch is on. */
  assertEnabled(): void;
  baseUrl(fallback: string): string;
  get(url: string, opts?: { signal?: AbortSignal }): Promise<HttpResponse>;
  request(url: string, opts?: HttpRequestOptions): Promise<HttpResponse>;
}

export function createHttpClient(o: HttpClientOptions): HttpClient {
  const env = o.env ?? process.env;
  const envVar = `PRACTICE_${o.id.toUpperCase()}_ENABLED`;
  const fetchImpl = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const maxAttempts = o.maxAttempts ?? 3;
  const timeoutMs = o.timeoutMs ?? Number(env.PRACTICE_HTTP_TIMEOUT_MS ?? 30_000);
  const minInterval = Number(env.PRACTICE_HTTP_MIN_INTERVAL_MS ?? 2000);
  const userAgent = env.PRACTICE_HTTP_USER_AGENT ?? "lawyerAI-research/0.1 (court practice analytics)";

  const enabled = () => ["1", "true", "yes"].includes((env[envVar] ?? "").toLowerCase());
  let nextSlot = 0;
  let queue: Promise<unknown> = Promise.resolve();

  /** Waits for this client's turn: at least `minInterval` ms between request starts. */
  const slot = (): Promise<void> => {
    const turn = queue.then(async () => {
      const wait = nextSlot - now();
      if (wait > 0) await sleep(wait);
      nextSlot = now() + minInterval;
    });
    queue = turn.catch(() => undefined);
    return turn;
  };

  return {
    envVar,
    enabled,
    assertEnabled() {
      if (!enabled()) throw new SourceDisabledError(o.id, envVar);
    },
    baseUrl: (fallback) => env[`PRACTICE_${o.id.toUpperCase()}_BASE_URL`] ?? fallback,
    async get(url, opts) {
      return this.request(url, opts);
    },
    async request(url, opts) {
      this.assertEnabled();
      let lastErr: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await slot();
        try {
          const signals = [AbortSignal.timeout(timeoutMs), ...(opts?.signal ? [opts.signal] : [])];
          const res = await fetchImpl(url, {
            method: opts?.method ?? "GET",
            body: opts?.body,
            headers: {
              "user-agent": userAgent,
              accept: opts?.body ? "application/json" : "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5",
              ...opts?.headers,
            },
            signal: AbortSignal.any(signals),
          });
          if (res.status === 429 || res.status >= 500) {
            const retryAfter = Number(res.headers.get("retry-after"));
            lastErr = new Error(`HTTP ${res.status} for ${url}`);
            if (attempt < maxAttempts) await sleep(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
            continue;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          return {
            bytes: new Uint8Array(await res.arrayBuffer()),
            contentType: res.headers.get("content-type") ?? "",
            url: res.url || url,
          };
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          lastErr = err;
          if (err instanceof Error && /^HTTP 4\d\d/.test(err.message)) throw err;
          if (attempt < maxAttempts) await sleep(1000 * 2 ** attempt);
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    },
  };
}
