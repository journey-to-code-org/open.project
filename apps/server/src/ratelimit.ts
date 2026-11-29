// Per-user request limiter (DESIGN.md 2.5, rule 15). A sliding one-minute window per GitHub user.
// Counters live in process (D11): one replica is assumed.

const WINDOW_MS = 60_000;

/** A request refused by a limiter or by the GitHub budget. Maps to 429 with Retry-After (DESIGN.md 5.5). */
export class RateLimitedError extends Error {
  constructor(public readonly retryAfterSec: number) {
    super("Too many requests. Try again shortly.");
    this.name = "RateLimitedError";
  }
}

export class UserRateLimiter {
  private readonly hits = new Map<number, number[]>();
  private readonly limit: number;
  private readonly now: () => number;

  constructor(opts: { limitPerMinute: number; now?: () => number }) {
    this.limit = opts.limitPerMinute;
    this.now = opts.now ?? Date.now;
  }

  /** True when the request is allowed; false when the user is over the limit (the route answers 429). */
  take(githubId: number): boolean {
    const t = this.now();
    const recent = (this.hits.get(githubId) ?? []).filter((at) => at > t - WINDOW_MS);
    if (recent.length >= this.limit) {
      this.hits.set(githubId, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(githubId, recent);
    if (this.hits.size > 10_000) this.sweep(t);
    return true;
  }

  /** Seconds until the user may send again. Sent as Retry-After. */
  retryAfterSec(githubId: number): number {
    const t = this.now();
    const recent = (this.hits.get(githubId) ?? []).filter((at) => at > t - WINDOW_MS);
    if (recent.length < this.limit) return 0;
    const oldest = Math.min(...recent);
    return Math.max(1, Math.ceil((oldest + WINDOW_MS - t) / 1000));
  }

  private sweep(t: number) {
    for (const [id, times] of this.hits) {
      if (!times.some((at) => at > t - WINDOW_MS)) this.hits.delete(id);
    }
  }
}
