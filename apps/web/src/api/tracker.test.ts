import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./client";
import {
  cancelTrackerLink,
  confirmTrackerLink,
  deleteTrackerLink,
  projectTrackerLinks,
  trackerAccounts,
  trackerPending,
  unlinkTracker,
} from "./tracker";

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: () => Response) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("tracker API paths", () => {
  it("encodes the owner of a project's links and keeps the number", async () => {
    const calls = fakeFetch(() => json(200, { links: [] }));
    await projectTrackerLinks("a b/c", 7);
    expect(calls[0]!.url).toBe("/api/projects/a%20b%2Fc/7/tracker-links");
    expect(calls[0]!.init.method).toBe("GET");
  });

  it("encodes a link id before it goes into the path", async () => {
    const calls = fakeFetch(() => new Response(null, { status: 204 }));
    await deleteTrackerLink("TL_1/2?x");
    expect(calls[0]!.url).toBe("/api/tracker-links/TL_1%2F2%3Fx");
    expect(calls[0]!.init.method).toBe("DELETE");
  });

  it("puts the provider name in the account path", async () => {
    const calls = fakeFetch(() => new Response(null, { status: 204 }));
    await unlinkTracker("linear");
    expect(calls[0]!.url).toBe("/api/tracker/accounts/linear");
    expect(calls[0]!.init.method).toBe("DELETE");
  });

  it("puts the bridge's provider name in the account path", async () => {
    const calls = fakeFetch(() => new Response(null, { status: 204 }));
    await unlinkTracker("bridge");
    expect(calls[0]!.url).toBe("/api/tracker/accounts/bridge");
    expect(calls[0]!.init.method).toBe("DELETE");
  });
});

describe("tracker API requests", () => {
  it("reads the waiting account with a GET and no body", async () => {
    const calls = fakeFetch(() => json(200, { provider: "jira", displayName: "Ada", kind: "identity" }));
    await expect(trackerPending()).resolves.toEqual({ provider: "jira", displayName: "Ada", kind: "identity" });
    expect(calls[0]!.url).toBe("/auth/tracker/pending");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("confirms with a JSON POST, so the server accepts the content type", async () => {
    const calls = fakeFetch(() => json(200, { linked: true, provider: "jira", requeued: 2 }));
    await expect(confirmTrackerLink()).resolves.toEqual({ linked: true, provider: "jira", requeued: 2 });
    expect(calls[0]!.url).toBe("/auth/tracker/confirm");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({ "content-type": "application/json" });
    expect(calls[0]!.init.body).toBe("{}");
  });

  it("surfaces a dead code as an ApiError with status 410", async () => {
    fakeFetch(() => json(410, { error: "The link code is no longer valid." }));
    const err = await confirmTrackerLink().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(410);
  });

  it("cancels with a POST and resolves on a 204", async () => {
    const calls = fakeFetch(() => new Response(null, { status: 204 }));
    await expect(cancelTrackerLink()).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/auth/tracker/cancel");
    expect(calls[0]!.init.method).toBe("POST");
  });

  it("returns the links as the server sent them", async () => {
    const link = {
      id: "TL_1",
      provider: "jira",
      externalKey: "OPS-4",
      externalUrl: "https://example.atlassian.net/browse/OPS-4",
      githubKind: "issue",
      repository: "acme/app",
      syncStatus: true,
      createdAt: 1700000000000,
      canRemove: false,
    };
    const calls = fakeFetch(() => json(200, { links: [link] }));
    await expect(projectTrackerLinks("acme", 3)).resolves.toEqual({ links: [link] });
    expect(calls[0]!.init.method).toBe("GET");
  });

  it("lists the configured trackers and the linked accounts with a GET", async () => {
    const calls = fakeFetch(() => json(200, { configured: ["jira"], accounts: [{ provider: "jira", linkedAt: 1700000000000 }] }));
    await expect(trackerAccounts()).resolves.toEqual({ configured: ["jira"], accounts: [{ provider: "jira", linkedAt: 1700000000000 }] });
    expect(calls[0]!.url).toBe("/api/tracker/accounts");
    expect(calls[0]!.init.method).toBe("GET");
  });

  it("resolves an unlink on a 204 without parsing a body", async () => {
    fakeFetch(() => new Response(null, { status: 204 }));
    await expect(unlinkTracker("jira")).resolves.toBeUndefined();
  });
});
