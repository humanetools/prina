/**
 * A per-minute limit for the public plane, held in this instance's memory.
 *
 * With several instances each one counts on its own, so the effective limit is "per instance" —
 * good enough to stop a loop, not a quota. Totals that must hold across instances are counted
 * from the database by the caller (a form's daily cap, the chatbot's daily budget).
 */
const WINDOW_MS = 60_000;
/** Map hygiene: drop expired windows once the map grows past this */
const PRUNE_AT = 10_000;

export interface RateLimiter {
  /** true = allowed, and counted; false = over the limit for this minute */
  allow(key: string, perMinute: number, now?: number): boolean;
  reset(): void;
}

export function createRateLimiter(): RateLimiter {
  const buckets = new Map<string, { count: number; windowStart: number }>();
  return {
    allow(key, perMinute, now = Date.now()) {
      if (buckets.size > PRUNE_AT) {
        for (const [k, b] of buckets) if (now - b.windowStart >= WINDOW_MS) buckets.delete(k);
      }
      const bucket = buckets.get(key);
      if (!bucket || now - bucket.windowStart >= WINDOW_MS) {
        buckets.set(key, { count: 1, windowStart: now });
        return true;
      }
      bucket.count += 1;
      return bucket.count <= perMinute;
    },
    reset: () => buckets.clear(),
  };
}
