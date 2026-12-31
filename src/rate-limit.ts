export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  now?: () => Date;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface WindowEntry {
  count: number;
  resetAt: number;
}

const PRUNE_THRESHOLD = 10_000;

export class RateLimiter {
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly now: () => Date;
  private readonly entries = new Map<string, WindowEntry>();
  private lastPruneAt = Number.NEGATIVE_INFINITY;

  constructor(options: RateLimiterOptions) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.now = options.now ?? (() => new Date());
  }

  check(key: string): RateLimitResult {
    const nowMs = this.now().getTime();
    this.prune(nowMs);

    let entry = this.entries.get(key);
    if (!entry || entry.resetAt <= nowMs) {
      entry = { count: 0, resetAt: nowMs + this.windowMs };
      this.entries.set(key, entry);
    }
    entry.count += 1;

    if (entry.count > this.maxRequests) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private prune(nowMs: number): void {
    if (nowMs - this.lastPruneAt < this.windowMs && this.entries.size < PRUNE_THRESHOLD) {
      return;
    }
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= nowMs) this.entries.delete(key);
    }
    this.lastPruneAt = nowMs;
  }
}
