import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./client";
import { createCalendarFeed, listCalendarFeeds, revokeCalendarFeed, updateCalendarFeed } from "./calendar";

type Call = { url: string; init: RequestInit };

/** Stubs fetch with one fixed response and records each request. A null body sends no body (a 204). */
function fakeFetch(status: number, body: unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (body === null) return new Response(null, { status });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

const INPUT = { label: "Work", repos: ["acme/app"], boards: ["acme/3"] };
const FEED = { id: "CF_1", label: "Work", repos: ["acme/app"], boards: ["acme/3"], createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("calendar feed API", () => {
  it("lists the feeds with a GET to the feeds route, as the signed-in person", async () => {
    const calls = fakeFetch(200, { feeds: [FEED] });
    await expect(listCalendarFeeds()).resolves.toEqual({ feeds: [FEED] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/calendar/feeds");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.credentials).toBe("same-origin");
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("creates a feed with a POST of the label and sources, and returns the feed with its one-time url", async () => {
    const calls = fakeFetch(201, { feed: FEED, url: "https://example.test/calendar/abc.ics" });
    await expect(createCalendarFeed(INPUT)).resolves.toEqual({ feed: FEED, url: "https://example.test/calendar/abc.ics" });
    expect(calls[0]?.url).toBe("/api/calendar/feeds");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(INPUT);
  });

  it("updates a feed with a PUT to its encoded id, sending the label and sources", async () => {
    const calls = fakeFetch(200, { feed: { ...FEED, label: "Home" } });
    await expect(updateCalendarFeed("CF/1 x", { ...INPUT, label: "Home" })).resolves.toEqual({ feed: { ...FEED, label: "Home" } });
    expect(calls[0]?.url).toBe("/api/calendar/feeds/CF%2F1%20x");
    expect(calls[0]?.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ ...INPUT, label: "Home" });
  });

  it("revokes a feed with a DELETE to its encoded id, and resolves with nothing on a 204", async () => {
    const calls = fakeFetch(204, null);
    await expect(revokeCalendarFeed("CF_1")).resolves.toBeUndefined();
    expect(calls[0]?.url).toBe("/api/calendar/feeds/CF_1");
    expect(calls[0]?.init.method).toBe("DELETE");
  });

  it("rejects with the server's message when a feed is not found", async () => {
    fakeFetch(404, { error: "Not found" });
    const err = await revokeCalendarFeed("CF_missing").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: "Not found" });
  });
});
