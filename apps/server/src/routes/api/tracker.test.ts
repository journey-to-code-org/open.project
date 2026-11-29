import { NotFoundError, type ActingGateways } from "@open-project/core";
import { MemoryStore, type TrackerLink } from "@open-project/store";
import type { TrackerRuntime } from "@open-project/tracker";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";

const json = { "content-type": "application/json" };
// Link ids are SHA-256 hex, so these fixtures match the route's id pattern.
const LINK_A = "a".repeat(64);
const LINK_B = "b".repeat(64);
const LINK_C = "c".repeat(64);

function link(p: Partial<TrackerLink> & Pick<TrackerLink, "id">): TrackerLink {
  return {
    provider: "jira",
    externalId: p.id,
    externalKey: "PHQ-12",
    externalUrl: "https://acme.atlassian.net/browse/PHQ-12",
    githubKind: "issue",
    owner: "acme",
    repository: "acme/web",
    contentNodeId: "I_1",
    itemNodeId: "PVTI_1",
    projectNodeId: "P1",
    syncStatus: true,
    createdBy: 7,
    createdAt: 1000,
    ...p,
  };
}

/** A tracker runtime for the account routes. Only the providers, accountsFor and unlink are used. */
function fakeTracker(o: { providers?: string[]; accounts?: object[] } = {}) {
  const accountsFor = vi.fn(async (_githubId: number) => o.accounts ?? []);
  const unlink = vi.fn(async (_githubId: number, _provider: string) => 1);
  const tracker = { providers: o.providers ?? ["jira"], accountsFor, unlink } as unknown as TrackerRuntime;
  return { tracker, accountsFor, unlink };
}

async function setup(tracker: TrackerRuntime | null = null) {
  const store = new MemoryStore();
  // The people who made the links (GitHub ids 7 and 8) signed in, so the store knows them (as in production).
  for (const [githubId, login] of [[7, "ada"], [8, "bo"]] as const) {
    await store.upsertUser({ githubId, login, tokens: { accessToken: "test-token", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  }
  const findProject = vi.fn(async (owner: string, number: number) => ({ id: "P1", number, title: "Roadmap", url: "u", closed: false, owner }));
  const acting = { projects: { findProject } } as unknown as ActingGateways;
  const github = createFakeGitHubPort({ forUser: vi.fn(async () => acting) });
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
    // Every test calls several routes; the per-user limiter must not turn an answer into a 429.
    apiLimits: { mutationsPerMinute: 10_000, readsPerMinute: 10_000 },
    tracker,
  });
  const cookies = { op_sid: app.signCookie(await store.createSession(7, 60_000)) };
  const otherCookies = { op_sid: app.signCookie(await store.createSession(8, 60_000)) };
  return { app, store, findProject, cookies, otherCookies };
}

describe("tracker links of a project", () => {
  it("lists the project's links, and marks canRemove only for the person who created each", async () => {
    const { app, store, cookies, findProject } = await setup(fakeTracker().tracker);
    await store.createTrackerLink(link({ id: LINK_A, createdBy: 7 }));
    await store.createTrackerLink(
      link({
        id: LINK_B,
        createdBy: 8,
        provider: "linear",
        externalKey: "ENG-3",
        externalUrl: "https://linear.app/acme/issue/ENG-3",
        githubKind: "draft",
        repository: null,
        syncStatus: false,
        createdAt: 2000,
      }),
    );
    await store.createTrackerLink(link({ id: LINK_C, projectNodeId: "P2" }));

    const r = await app.inject({ url: "/api/projects/acme/3/tracker-links", cookies });
    expect(r.statusCode).toBe(200);
    expect(findProject).toHaveBeenCalledWith("acme", 3);
    const links = r.json().links as Array<Record<string, unknown>>;
    // The link in project P2 is not listed, and no other field of a link leaks.
    expect(links).toHaveLength(2);
    expect(links.find((l) => l.id === LINK_A)).toEqual({
      id: LINK_A,
      provider: "jira",
      externalKey: "PHQ-12",
      externalUrl: "https://acme.atlassian.net/browse/PHQ-12",
      githubKind: "issue",
      repository: "acme/web",
      syncStatus: true,
      createdAt: 1000,
      canRemove: true,
    });
    expect(links.find((l) => l.id === LINK_B)).toEqual({
      id: LINK_B,
      provider: "linear",
      externalKey: "ENG-3",
      externalUrl: "https://linear.app/acme/issue/ENG-3",
      githubKind: "draft",
      repository: null,
      syncStatus: false,
      createdAt: 2000,
      canRemove: false,
    });
  });

  it("answers 404 when the person cannot read the project", async () => {
    const { app, findProject, cookies } = await setup();
    findProject.mockRejectedValueOnce(new NotFoundError("Project acme#3"));
    const r = await app.inject({ url: "/api/projects/acme/3/tracker-links", cookies });
    expect(r.statusCode).toBe(404);
  });

  it("answers 400 for a project number that is not a number, and 401 without a session", async () => {
    const { app, cookies } = await setup();
    expect((await app.inject({ url: "/api/projects/acme/abc/tracker-links", cookies })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/projects/acme/3/tracker-links" })).statusCode).toBe(401);
  });
});

describe("removing a tracker link", () => {
  it("removes a link the person created, and answers as missing for one someone else created", async () => {
    const { app, store, cookies, otherCookies } = await setup();
    await store.createTrackerLink(link({ id: LINK_A, createdBy: 7 }));

    const theirs = await app.inject({ method: "DELETE", url: `/api/tracker-links/${LINK_A}`, cookies: otherCookies, headers: json, payload: {} });
    expect(theirs.statusCode).toBe(404);
    expect(theirs.json()).toEqual({ error: "Tracker link not found" });
    expect(await store.getTrackerLink(LINK_A)).not.toBeNull();

    const mine = await app.inject({ method: "DELETE", url: `/api/tracker-links/${LINK_A}`, cookies, headers: json, payload: {} });
    expect(mine.statusCode).toBe(204);
    expect(await store.getTrackerLink(LINK_A)).toBeNull();

    const gone = await app.inject({ method: "DELETE", url: `/api/tracker-links/${LINK_C}`, cookies, headers: json, payload: {} });
    expect(gone.statusCode).toBe(404);
  });

  it("answers 400 for a malformed link id, and 401 without a session", async () => {
    const { app, cookies } = await setup();
    expect((await app.inject({ method: "DELETE", url: "/api/tracker-links/not-a-link", cookies, headers: json, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "DELETE", url: `/api/tracker-links/${LINK_A}`, headers: json, payload: {} })).statusCode).toBe(401);
  });
});

describe("tracker accounts", () => {
  it("lists the configured trackers and the person's accounts, with only the provider and link time", async () => {
    const { tracker, accountsFor } = fakeTracker({
      providers: ["jira", "linear"],
      accounts: [{ provider: "jira", linkedAt: 5, externalAccountId: "not-for-the-web" }],
    });
    const { app, cookies } = await setup(tracker);
    const r = await app.inject({ url: "/api/tracker/accounts", cookies });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ configured: ["jira", "linear"], accounts: [{ provider: "jira", linkedAt: 5 }] });
    expect(accountsFor).toHaveBeenCalledWith(7);
  });

  it("lists nothing when no tracker is set up", async () => {
    const { app, cookies } = await setup(null);
    const r = await app.inject({ url: "/api/tracker/accounts", cookies });
    expect(r.json()).toEqual({ configured: [], accounts: [] });
  });

  it("unlinks one tracker for the person with 204, and refuses an unknown tracker with 400", async () => {
    const { tracker, unlink } = fakeTracker();
    const { app, cookies } = await setup(tracker);
    const unknown = await app.inject({ method: "DELETE", url: "/api/tracker/accounts/github", cookies, headers: json, payload: {} });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toEqual({ error: "Unknown tracker" });
    expect(unlink).not.toHaveBeenCalled();

    const jira = await app.inject({ method: "DELETE", url: "/api/tracker/accounts/jira", cookies, headers: json, payload: {} });
    expect(jira.statusCode).toBe(204);
    expect(unlink).toHaveBeenCalledWith(7, "jira");
  });

  it("unlinks the Linear and the bridge accounts of the person as well, and only for that person", async () => {
    const { tracker, unlink } = fakeTracker({ providers: ["jira", "linear", "bridge"] });
    const { app, cookies, otherCookies } = await setup(tracker);
    for (const provider of ["linear", "bridge"] as const) {
      const r = await app.inject({ method: "DELETE", url: `/api/tracker/accounts/${provider}`, cookies, headers: json, payload: {} });
      expect(r.statusCode).toBe(204);
      expect(unlink).toHaveBeenLastCalledWith(7, provider);
    }
    const other = await app.inject({ method: "DELETE", url: "/api/tracker/accounts/bridge", cookies: otherCookies, headers: json, payload: {} });
    expect(other.statusCode).toBe(204);
    expect(unlink).toHaveBeenLastCalledWith(8, "bridge");
    expect(unlink).toHaveBeenCalledTimes(3);
  });

  it("answers 401 for the account routes without a session", async () => {
    const { app } = await setup(fakeTracker().tracker);
    expect((await app.inject({ url: "/api/tracker/accounts" })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: "/api/tracker/accounts/jira", headers: json, payload: {} })).statusCode).toBe(401);
  });
});
