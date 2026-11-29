import { GitHubRequestError, GraphQLRequestError, type RequestBudget } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { budgetGate, observeRateLimit, retryAfterFrom, TimedCache, toGitHubRequestError, toGraphQLRequestError, userOctokit, redeliverFailed, READ_CACHE_MS, type DeliveryRequest } from "./github";
import { RateLimitedError } from "./ratelimit";

const NOW = 1_700_000_000_000;

describe("TimedCache", () => {
  let t = NOW;
  beforeEach(() => (t = NOW));

  it("reuses a value for five minutes and then forgets it", () => {
    const cache = new TimedCache<boolean>(READ_CACHE_MS, () => t);
    cache.set("repo:1:R1", true);
    t = NOW + READ_CACHE_MS - 1;
    expect(cache.get("repo:1:R1")).toBe(true);
    t = NOW + READ_CACHE_MS;
    expect(cache.get("repo:1:R1")).toBeUndefined();
  });

  it("keeps keys apart: another user's answer is not reused", () => {
    const cache = new TimedCache<boolean>(READ_CACHE_MS, () => t);
    cache.set("repo:1:R1", false);
    expect(cache.get("repo:2:R1")).toBeUndefined();
  });

  it("the read cache lasts five minutes", () => {
    expect(READ_CACHE_MS).toBe(300_000);
  });
});

describe("retryAfterFrom", () => {
  it("uses Retry-After in seconds", () => {
    expect(retryAfterFrom({ "retry-after": "30" }, NOW)).toBe(30);
  });

  it("uses the reset time when the quota is empty", () => {
    const reset = String(Math.floor(NOW / 1000) + 100);
    expect(retryAfterFrom({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }, NOW)).toBe(100);
  });

  it("is undefined when GitHub gave no window", () => {
    expect(retryAfterFrom({ "x-ratelimit-remaining": "4000" }, NOW)).toBeUndefined();
    expect(retryAfterFrom(undefined, NOW)).toBeUndefined();
  });
});

describe("toGitHubRequestError", () => {
  it("keeps the status and the retry window of an Octokit error", () => {
    const err = toGitHubRequestError({ status: 403, message: "secondary limit", response: { headers: { "retry-after": "60" } } }, NOW);
    expect(err).toBeInstanceOf(GitHubRequestError);
    expect(err).toMatchObject({ status: 403, retryAfterSec: 60, message: "secondary limit" });
  });

  it("defaults to 500 when the error has no status", () => {
    expect(toGitHubRequestError(new Error("socket hang up"), NOW)).toMatchObject({ status: 500 });
  });
});

describe("toGraphQLRequestError", () => {
  it("a RATE_LIMITED error inside a 200 response becomes status 429", () => {
    const out = toGraphQLRequestError(
      { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }], status: 200 },
      NOW,
    );
    expect(out).toBeInstanceOf(GraphQLRequestError);
    expect(out).toMatchObject({ type: "RATE_LIMITED", status: 429 });
  });

  it("a secondary-limit message becomes status 429 even without a type", () => {
    expect(toGraphQLRequestError({ errors: [{ message: "You have exceeded a secondary rate limit" }], status: 200 }, NOW)).toMatchObject({
      status: 429,
    });
  });

  it("keeps the first error's type and message for ordinary GraphQL errors", () => {
    expect(toGraphQLRequestError({ errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }], status: 200 }, NOW)).toMatchObject({
      type: "FORBIDDEN",
      message: "Resource not accessible",
      status: 200,
    });
  });

  it("an HTTP 504 with no GraphQL errors is a GraphQL timeout", () => {
    expect(toGraphQLRequestError({ message: "gateway timeout", status: 504 }, NOW)).toMatchObject({ status: 504, type: null });
  });

  it("any other HTTP failure is a GitHub request error (so 401 means reauth)", () => {
    const out = toGraphQLRequestError({ message: "Bad credentials", status: 401 }, NOW);
    expect(out).toBeInstanceOf(GitHubRequestError);
    expect(out).toMatchObject({ status: 401 });
  });
});

describe("observeRateLimit", () => {
  it("passes the limits from the headers to the budget, with the named resource", () => {
    const observe = vi.fn();
    const budget = { observe } as unknown as RequestBudget;
    observeRateLimit(budget, "/graphql", {
      "x-ratelimit-remaining": "4000",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-reset": "1700000000",
      "x-ratelimit-resource": "graphql",
    });
    expect(observe).toHaveBeenCalledWith("graphql", 4000, 5000, 1700000000);
  });

  it("falls back to the URL for the resource when the header is absent", () => {
    const observe = vi.fn();
    const budget = { observe } as unknown as RequestBudget;
    const headers = { "x-ratelimit-remaining": "10", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1700000000" };
    observeRateLimit(budget, "/graphql", headers);
    observeRateLimit(budget, "/repos/o/r", headers);
    expect(observe.mock.calls.map((c) => c[0])).toEqual(["graphql", "core"]);
  });

  it("does nothing when the headers are missing", () => {
    const observe = vi.fn();
    observeRateLimit({ observe } as unknown as RequestBudget, "/x", {});
    expect(observe).not.toHaveBeenCalled();
  });
});

describe("budgetGate (DESIGN.md 2.5)", () => {
  function fakeBudget(over: Partial<{ paused: number | null; take: boolean }> = {}) {
    const state = { paused: over.paused ?? null };
    const budget = {
      pausedUntil: vi.fn(() => state.paused),
      take: vi.fn(() => over.take ?? true),
      pause: vi.fn((until: number) => {
        state.paused = until;
      }),
    };
    return { budget, state, asBudget: budget as unknown as RequestBudget };
  }

  it("admits a request while the budget has room and is not paused", () => {
    const f = fakeBudget();
    const gate = budgetGate(f.asBudget, () => NOW);
    expect(() => gate.admit("core")).not.toThrow();
    expect(f.budget.take).toHaveBeenCalledWith(1, "core");
  });

  it("refuses with a 429 while the principal is paused, counting down to the pause end", () => {
    const f = fakeBudget({ paused: NOW + 90_000 });
    const gate = budgetGate(f.asBudget, () => NOW);
    expect(() => gate.admit("graphql")).toThrow(RateLimitedError);
    try {
      gate.admit("graphql");
    } catch (e) {
      expect((e as RateLimitedError).retryAfterSec).toBe(90);
    }
    expect(f.budget.take).not.toHaveBeenCalled();
  });

  it("refuses with a 429 when the budget is spent", () => {
    const f = fakeBudget({ take: false });
    const gate = budgetGate(f.asBudget, () => NOW);
    expect(() => gate.admit("core")).toThrow(RateLimitedError);
  });

  it("a 403 with a retry window pauses the principal for that long", () => {
    const f = fakeBudget();
    const gate = budgetGate(f.asBudget, () => NOW);
    gate.failed({ status: 403, response: { headers: { "retry-after": "120" } } });
    expect(f.budget.pause).toHaveBeenCalledWith(NOW + 120_000);
  });

  it("an ordinary 500 does not pause anyone", () => {
    const f = fakeBudget();
    const gate = budgetGate(f.asBudget, () => NOW);
    gate.failed({ status: 500, response: { headers: { "retry-after": "120" } } });
    expect(f.budget.pause).not.toHaveBeenCalled();
  });
});

describe("clock", () => {
  afterEach(() => vi.useRealTimers());
  it("the read cache uses the injected clock, not the wall clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const cache = new TimedCache<string>(1_000);
    cache.set("k", "v");
    vi.advanceTimersByTime(1_000);
    expect(cache.get("k")).toBeUndefined();
  });
});

describe("userOctokit", () => {
  const counting = (respond: () => Response) => {
    const calls: string[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      return respond();
    }) as typeof globalThis.fetch;
    return { calls, fetch };
  };

  it("sends a mutation once when GitHub answers 502, so an applied write is never re-sent", async () => {
    const { calls, fetch } = counting(() => new Response("Bad Gateway", { status: 502 }));
    const octokit = userOctokit("t", { fetch });
    await expect(octokit.graphql("mutation AddComment { addComment(input: {subjectId: \"I_1\", body: \"x\"}) { clientMutationId } }")).rejects.toMatchObject({ status: 502 });
    expect(calls).toHaveLength(1);
  });

  it("does not sleep and retry inside the request on a rate limit; the 403 reaches the caller at once", async () => {
    const { calls, fetch } = counting(
      () =>
        new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
          status: 403,
          headers: { "content-type": "application/json", "retry-after": "30" },
        }),
    );
    const octokit = userOctokit("t", { fetch });
    const started = Date.now();
    await expect(octokit.request("POST /repos/{owner}/{repo}/issues", { owner: "o", repo: "r", title: "x" })).rejects.toMatchObject({ status: 403 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(calls).toHaveLength(1);
  });
});

describe("redeliverFailed", () => {
  const event = { deliveryId: "", kind: "issue.closed", subject: "issue", action: "closed", installationId: null, owner: null, nodeId: null, projectNodeId: null, contentNodeId: null, repositoryNodeId: null, headSha: null };

  function github(listed: unknown[], failOn: number[] = []) {
    const posted: number[] = [];
    const request = (async (route: string, params: Record<string, unknown>) => {
      if (route.startsWith("GET")) return { data: listed, headers: {} };
      const id = params.delivery_id as number;
      if (failOn.includes(id)) throw Object.assign(new Error("Unprocessable"), { status: 422 });
      posted.push(id);
      return { data: {}, headers: {} };
    }) as DeliveryRequest;
    return { request, posted };
  }

  it("sends one attempt per guid, skips redeliveries, recovered guids and guids in the ledger", async () => {
    const store = new MemoryStore();
    // g-done was processed after an earlier redelivery: its guid is in the ledger.
    await store.enqueueEvent({ deliveryId: "g-done", eventName: "issues", event: { ...event, deliveryId: "g-done" }, sinks: [], now: 0 });
    const { request, posted } = github([
      { id: 1, guid: "g-fail", status_code: 500, redelivery: false },
      { id: 2, guid: "g-fail", status_code: 500, redelivery: true },
      { id: 3, guid: "g-fail", status_code: 500, redelivery: true },
      { id: 4, guid: "g-done", status_code: 500, redelivery: false },
      { id: 5, guid: "g-ok", status_code: 500, redelivery: false },
      { id: 6, guid: "g-ok", status_code: 202, redelivery: true },
    ]);
    expect(await redeliverFailed(request, store, { warn: () => {} })).toBe(1);
    expect(posted).toEqual([1]);
  });

  it("keeps going after one attempt fails", async () => {
    const warn = vi.fn();
    const { request, posted } = github(
      [
        { id: 1, guid: "a", status_code: 500, redelivery: false },
        { id: 2, guid: "b", status_code: 500, redelivery: false },
      ],
      [1],
    );
    expect(await redeliverFailed(request, new MemoryStore(), { warn })).toBe(1);
    expect(posted).toEqual([2]);
    expect(warn).toHaveBeenCalled();
  });
});
