import type { Clock } from "../interfaces";

export interface RateLimitOptions {
  /** Burst size per key. */
  capacity: number;
  /** Sustained events per second per key. */
  refillPerSec: number;
  /** Keys remembered at most (oldest evicted). Default 4096. */
  maxKeys?: number;
}

/**
 * Hook ingest default: a busy session emits a few events per tool call, so 50/s sustained with a burst
 * of 200 never limits a real claude but stops a runaway local process from flooding SQLite and the bus.
 * Loopback auth failures are never rate-limited (0002: that would let a local process DoS the hooks);
 * this limits authenticated volume per thread/session only.
 */
export const DEFAULT_HOOK_RATE_LIMIT: RateLimitOptions = { capacity: 200, refillPerSec: 50 };

/** Token bucket per key, driven by the injected clock (deterministic in tests). */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly maxKeys: number;

  constructor(
    private readonly opts: RateLimitOptions,
    private readonly clock: Clock,
  ) {
    this.maxKeys = opts.maxKeys ?? 4096;
  }

  /** true when an event for `key` is allowed now (and consumes one token). */
  take(key: string): boolean {
    const now = this.clock.now();
    let b = this.buckets.get(key);
    if (b) {
      this.buckets.delete(key);
      b.tokens = Math.min(this.opts.capacity, b.tokens + (Math.max(0, now - b.at) / 1000) * this.opts.refillPerSec);
      b.at = now;
    } else {
      b = { tokens: this.opts.capacity, at: now };
    }
    this.buckets.set(key, b);
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}
