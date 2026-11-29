/**
 * Per-principal request budget (DESIGN.md 2.5). Budgets live in process (D11). Each resource (REST
 * "core" and GraphQL) has its own counter. The limit and remaining count come from GitHub when they
 * are observed; until then the configured perHour applies, in one-hour windows.
 */

interface ResourceState {
  limit: number;
  remaining: number;
  resetAt: number; // epoch ms
}

export class RequestBudget {
  private readonly perHour: number;
  private readonly reserve: number;
  private readonly now: () => number;
  private readonly resources = new Map<"core" | "graphql", ResourceState>();
  private pausedTo: number | null = null;

  /** Defaults (DESIGN.md 4.1): perHour 5000, reserve 0.2. */
  constructor(opts: { perHour?: number; reserve?: number; now?: () => number } = {}) {
    const perHour = opts.perHour ?? 5000;
    const reserve = opts.reserve ?? 0.2;
    if (!(perHour > 0)) throw new Error("perHour must be positive");
    if (!(reserve >= 0 && reserve < 1)) throw new Error("reserve must be in [0, 1)");
    this.perHour = perHour;
    this.reserve = reserve;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Spends `points` from `resource` if that keeps the reserve. Returns false when the principal is
   * paused, or when the spend would dip into the reserve. A refused call spends nothing.
   */
  take(points = 1, resource: "core" | "graphql" = "core"): boolean {
    const now = this.now();
    if (this.pausedUntil() !== null) return false;
    const state = this.state(resource, now);
    const floor = Math.ceil(state.limit * this.reserve);
    if (state.remaining - points < floor) return false;
    state.remaining -= points;
    return true;
  }

  /** Records what GitHub reported: REST x-ratelimit-* headers, or GraphQL rateLimit { remaining limit resetAt }. */
  observe(resource: "core" | "graphql", remaining: number, limit: number, resetEpochSec: number): void {
    this.resources.set(resource, {
      limit,
      remaining,
      resetAt: resetEpochSec * 1000,
    });
  }

  /** A secondary limit (or a 403 with Retry-After) pauses every request from this principal until `untilMs`. */
  pause(untilMs: number): void {
    this.pausedTo = untilMs;
  }

  /** The epoch ms the pause ends, or null when the principal is not paused. */
  pausedUntil(): number | null {
    if (this.pausedTo === null) return null;
    if (this.now() >= this.pausedTo) {
      this.pausedTo = null;
      return null;
    }
    return this.pausedTo;
  }

  private state(resource: "core" | "graphql", now: number): ResourceState {
    let state = this.resources.get(resource);
    if (!state || now >= state.resetAt) {
      // No observation yet, or the window has passed: start a fresh hour at the configured budget.
      const limit = state?.limit ?? this.perHour;
      state = { limit, remaining: limit, resetAt: now + 3_600_000 };
      this.resources.set(resource, state);
    }
    return state;
  }
}
