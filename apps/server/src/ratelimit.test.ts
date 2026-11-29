import { describe, expect, it } from "vitest";
import { UserRateLimiter } from "./ratelimit";

describe("UserRateLimiter", () => {
  it("allows the limit within a minute and refuses the next request", () => {
    let t = 0;
    const limiter = new UserRateLimiter({ limitPerMinute: 3, now: () => t });
    expect([limiter.take(1), limiter.take(1), limiter.take(1), limiter.take(1)]).toEqual([true, true, true, false]);
  });

  it("counts each user separately", () => {
    const limiter = new UserRateLimiter({ limitPerMinute: 1, now: () => 0 });
    expect(limiter.take(1)).toBe(true);
    expect(limiter.take(2)).toBe(true);
    expect(limiter.take(1)).toBe(false);
  });

  it("frees a slot once the oldest request leaves the one-minute window", () => {
    let t = 0;
    const limiter = new UserRateLimiter({ limitPerMinute: 2, now: () => t });
    limiter.take(1); // t = 0
    t = 30_000;
    limiter.take(1); // t = 30 s
    expect(limiter.take(1)).toBe(false);
    t = 60_000; // the t = 0 request is now exactly a minute old and no longer counts
    expect(limiter.take(1)).toBe(true);
    expect(limiter.take(1)).toBe(false);
  });

  it("reports Retry-After as seconds until the oldest request leaves the window", () => {
    let t = 0;
    const limiter = new UserRateLimiter({ limitPerMinute: 1, now: () => t });
    expect(limiter.retryAfterSec(1)).toBe(0);
    limiter.take(1);
    t = 15_000;
    expect(limiter.retryAfterSec(1)).toBe(45);
    t = 59_500;
    expect(limiter.retryAfterSec(1)).toBe(1);
  });

  it("a refused request does not extend the window", () => {
    let t = 0;
    const limiter = new UserRateLimiter({ limitPerMinute: 1, now: () => t });
    limiter.take(1);
    t = 30_000;
    expect(limiter.take(1)).toBe(false);
    t = 60_000;
    expect(limiter.take(1)).toBe(true);
  });
});
