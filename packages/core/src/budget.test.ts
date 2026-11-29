import { describe, expect, it } from "vitest";
import { RequestBudget } from "./budget";

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("RequestBudget", () => {
  it("spends points but keeps the reserve back", () => {
    const b = new RequestBudget({ perHour: 10, reserve: 0.2, now: clock().now });
    // Reserve is 2 points, so 8 points can be spent.
    for (let i = 0; i < 8; i++) expect(b.take()).toBe(true);
    expect(b.take()).toBe(false);
  });

  it("refuses a spend that would dip into the reserve without spending anything", () => {
    const b = new RequestBudget({ perHour: 100, reserve: 0.2, now: clock().now });
    expect(b.take(75)).toBe(true); // 25 left, 5 would be spent: 20 left, which is the reserve
    expect(b.take(10)).toBe(false); // would leave 15, below the 20 reserve
    expect(b.take(5)).toBe(true); // leaves exactly 20
    expect(b.take(1)).toBe(false);
  });

  it("defaults to 5000 points an hour with a 20 percent reserve", () => {
    const b = new RequestBudget({ now: clock().now });
    expect(b.take(4000)).toBe(true); // leaves exactly the 1000-point reserve
    expect(b.take(1)).toBe(false);
  });

  it("keeps REST (core) and GraphQL budgets separate", () => {
    const b = new RequestBudget({ perHour: 10, reserve: 0, now: clock().now });
    for (let i = 0; i < 10; i++) b.take(1, "graphql");
    expect(b.take(1, "graphql")).toBe(false);
    expect(b.take(1, "core")).toBe(true);
  });

  it("uses the limit and remaining count GitHub reported, not the configured budget", () => {
    const c = clock();
    const b = new RequestBudget({ perHour: 5000, reserve: 0.2, now: c.now });
    b.observe("core", 3, 1000, c.now() / 1000 + 600);
    expect(b.take(1)).toBe(false); // 3 remaining, the reserve on a 1000 limit is 200
    c.advance(601_000); // the window resets; the observed limit still applies
    expect(b.take(1)).toBe(true);
    expect(b.take(799)).toBe(true);
    expect(b.take(1)).toBe(false);
  });

  it("starts a fresh hour when the window passes", () => {
    const c = clock();
    const b = new RequestBudget({ perHour: 10, reserve: 0, now: c.now });
    for (let i = 0; i < 10; i++) b.take();
    expect(b.take()).toBe(false);
    c.advance(3_600_000);
    expect(b.take()).toBe(true);
  });

  it("pauses every request until the pause ends", () => {
    const c = clock();
    const b = new RequestBudget({ perHour: 10, reserve: 0, now: c.now });
    expect(b.pausedUntil()).toBeNull();
    b.pause(c.now() + 60_000);
    expect(b.pausedUntil()).toBe(c.now() + 60_000);
    expect(b.take()).toBe(false);
    c.advance(59_999);
    expect(b.take()).toBe(false);
    c.advance(1);
    expect(b.pausedUntil()).toBeNull();
    expect(b.take()).toBe(true);
  });
});
