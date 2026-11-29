import {
  AuthenticationError, ClientRequestError, InvalidResponseError, NetworkError, RateLimitedError, ServerError,
} from "./errors";

/**
 * Read-only HTTP client for studio APIs.
 *  - GET only: this product never creates reservations or changes payments in the initial release
 *  - conservative client-side throttle (default 10 req/s, below Arketa's documented 25 req/s)
 *  - honours Retry-After on 429; exponential backoff with jitter on 429 / 5xx / network errors
 *  - never retries authentication failures
 *  - the Authorization header is never logged or included in error messages
 */
export interface HttpClientOptions {
  baseUrl: string;
  /** Sent on every request; may contain credentials. */
  headers: Record<string, string>;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  requestsPerSecond?: number;
  timeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Injectable for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface HttpResult {
  status: number;
  json: unknown;
  headers: Headers;
  /** How many attempts were needed (1 = first try succeeded). */
  attempts: number;
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export class HttpClient {
  private nextSlot = 0;
  private readonly o: Required<Omit<HttpClientOptions, "fetchImpl" | "sleep" | "random">> & Pick<HttpClientOptions, "fetchImpl" | "sleep" | "random">;

  constructor(opts: HttpClientOptions) {
    this.o = { maxRetries: 4, requestsPerSecond: 10, timeoutMs: 20_000, baseBackoffMs: 500, maxBackoffMs: 30_000, ...opts };
  }

  private sleep = (ms: number) => (this.o.sleep ? this.o.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));
  private rand = () => (this.o.random ?? Math.random)();

  /** Spaces requests so we stay under the configured rate even with concurrent callers. */
  private async throttle() {
    const interval = 1000 / this.o.requestsPerSecond;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + interval;
    if (slot > now) await this.sleep(slot - now);
  }

  async get(path: string, query: Record<string, string | number | undefined> = {}): Promise<HttpResult> {
    const url = new URL(path.replace(/^\//, ""), this.o.baseUrl.endsWith("/") ? this.o.baseUrl : `${this.o.baseUrl}/`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const doFetch = this.o.fetchImpl ?? fetch;

    let lastRetryAfter: number | null = null;
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= this.o.maxRetries + 1; attempt++) {
      await this.throttle();
      let res: Response;
      try {
        res = await doFetch(url, {
          method: "GET",
          headers: { Accept: "application/json", ...this.o.headers },
          signal: AbortSignal.timeout(this.o.timeoutMs),
          cache: "no-store",
        });
      } catch (e) {
        lastError = new NetworkError((e as Error).name === "TimeoutError" ? "request timed out" : "connection failed");
        if (attempt > this.o.maxRetries) throw lastError;
        await this.sleep(this.backoff(attempt, null));
        continue;
      }

      if (res.status === 401 || res.status === 403) throw new AuthenticationError(res.status);
      if (res.status === 429) {
        lastRetryAfter = parseRetryAfter(res.headers.get("retry-after"));
        lastError = new RateLimitedError(lastRetryAfter);
        if (attempt > this.o.maxRetries) throw lastError;
        await this.sleep(this.backoff(attempt, lastRetryAfter));
        continue;
      }
      if (res.status >= 500) {
        lastError = new ServerError(res.status);
        if (attempt > this.o.maxRetries) throw lastError;
        await this.sleep(this.backoff(attempt, parseRetryAfter(res.headers.get("retry-after"))));
        continue;
      }
      if (res.status >= 400) throw new ClientRequestError(res.status);

      let json: unknown;
      try {
        json = await res.json();
      } catch {
        throw new InvalidResponseError("the response body was not valid JSON");
      }
      return { status: res.status, json, headers: res.headers, attempts: attempt };
    }
    throw lastError ?? new NetworkError("unknown failure");
  }

  /** Exponential backoff with 50-100% jitter; a server-provided Retry-After is a floor. */
  private backoff(attempt: number, retryAfterMs: number | null): number {
    const exp = Math.min(this.o.maxBackoffMs, this.o.baseBackoffMs * 2 ** (attempt - 1));
    const jittered = exp * (0.5 + this.rand() * 0.5);
    return Math.round(Math.max(jittered, retryAfterMs ?? 0));
  }
}
