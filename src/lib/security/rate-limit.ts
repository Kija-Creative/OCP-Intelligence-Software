/**
 * Fixed-window in-memory rate limiter.
 *
 * PER-INSTANCE ONLY: on serverless each instance keeps its own counters, so this is
 * a speed bump, not a guarantee. Production should front public endpoints with a
 * shared store (Vercel KV / Upstash) or the Vercel WAF. See SECURITY.md.
 */
interface Bucket {
  count: number;
  resetAt: number;
}
const buckets = new Map<string, Bucket>();

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  if (buckets.size > 10_000) for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
  }
  b.count += 1;
  return {
    allowed: b.count <= limit,
    remaining: Math.max(0, limit - b.count),
    retryAfterSeconds: Math.ceil((b.resetAt - now) / 1000),
  };
}

export function resetRateLimits() {
  buckets.clear();
}
