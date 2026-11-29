// The bridge link code and the tracker sign-in cookies are bound to the GitHub session that received them (R3-cookie). The
// Secure flag follows the parsed public URL (R3-secure), and a repeated link key starts no Discord link (R3-query). These
// cases sit in their own file; auth.test.ts keeps the broader tracker sign-in tests, and this file repeats its small setup.
import { MemoryStore } from "@open-project/store";
import type { TrackerRuntime } from "@open-project/tracker";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../app";
import { LiveFeed } from "../live-feed";
import { createFakeGitHubPort } from "../testing/fake-github";

const WEB = "http://web";
const json = { "content-type": "application/json" };
const NOTHING_WAITING = "No tracker link is waiting. Create the ticket again.";

/** A tracker runtime for the link routes. The bridge code is "code-1"; the Atlassian account behind "good-code" is acc-1. */
function fakeTracker() {
  const peekLink = vi.fn(async (_code: string) => ({ provider: "jira" as const, displayName: "Tracker Person" }));
  const confirmLink = vi.fn(async (_githubId: number, _code: string) => ({ provider: "jira" as const, requeued: 2 }));
  const linkWithIdentity = vi.fn(async (_githubId: number, _identity: { provider: string; externalAccountId: string }) => ({
    provider: "jira" as const,
    requeued: 1,
  }));
  const cancelLink = vi.fn(async (_code: string) => undefined);
  const tracker = { providers: ["jira"], peekLink, confirmLink, linkWithIdentity, cancelLink } as unknown as TrackerRuntime;
  return { tracker, peekLink, confirmLink, linkWithIdentity, cancelLink };
}

/** Atlassian's token and profile endpoints for one account, as the tracker's sign-in calls them. Anything else is refused. */
function fakeAtlassian(): typeof fetch {
  const reply = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://auth.atlassian.com/oauth/token") {
      const body = JSON.parse(String(init?.body)) as { code?: string };
      return body.code === "good-code" ? reply(200, { access_token: "token-good-code" }) : reply(400, { error: "invalid_grant" });
    }
    if (url === "https://api.atlassian.com/me") {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      return headers.Authorization === "Bearer token-good-code" ? reply(200, { account_id: "acc-1", name: "Name of acc-1" }) : reply(401, {});
    }
    return reply(404, {});
  }) as unknown as typeof fetch;
}

/** The Set-Cookie lines of a response, as strings. */
function setCookieLines(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers["set-cookie"];
  return (Array.isArray(raw) ? raw : [raw]).filter((line): line is string => typeof line === "string");
}

async function setup(publicUrl = "http://localhost:3000") {
  const store = new MemoryStore();
  const fake = fakeTracker();
  const app = await buildApp({
    store,
    github: createFakeGitHubPort({
      // The default code signs in githubId 7, and "ok-2" signs in githubId 2.
      completeLogin: vi.fn(async (code: string) => ({ githubId: code === "ok-2" ? 2 : 7, login: "mikey" })),
    }),
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: WEB,
    publicUrl,
    tracker: fake.tracker,
    oauth: { jira: { clientId: "atl-client", clientSecret: "atl-secret" }, linear: null },
    oauthFetch: fakeAtlassian(),
  });

  /** The GitHub sign-in in one browser, optionally started by a query (tlink, tstart or link). */
  async function signIn(query = "", githubCode = "abc") {
    const login = await app.inject({ url: `/auth/github/login${query}` });
    const state = new URL(login.headers.location as string).searchParams.get("state");
    const stateCookie = login.cookies.find((c) => c.name === "op_oauth")!;
    const cb = await app.inject({ url: `/auth/github/callback?code=${githubCode}&state=${state}`, cookies: { op_oauth: stateCookie.value } });
    return {
      cb,
      sid: cb.cookies.find((c) => c.name === "op_sid")?.value,
      tcookie: cb.cookies.find((c) => c.name === "op_tlink")?.value,
      tstate: cb.cookies.find((c) => c.name === "op_tstate")?.value,
    };
  }

  /** A whole tracker sign-in in one browser: the GitHub sign-in, the tracker's sign-in, then back here with the proof. */
  async function trackerSignIn() {
    const { cb, sid, tstate } = await signIn("?tstart=jira");
    const trackerState = new URL(cb.headers.location as string).searchParams.get("state");
    const back = await app.inject({
      url: `/auth/tracker/callback?code=good-code&state=${trackerState ?? ""}`,
      cookies: { op_sid: sid ?? "", op_tstate: tstate ?? "" },
    });
    return { sid, proof: back.cookies.find((c) => c.name === "op_tproof")?.value };
  }

  return { app, store, fake, signIn, trackerSignIn };
}

describe("the bridge code belongs to the GitHub session that received it (R3-cookie)", () => {
  it("a code received by one session is refused to another: pending answers 404, and confirm consumes nothing", async () => {
    const { app, store, fake, signIn } = await setup();
    const { sid, tcookie } = await signIn("?tlink=code-1");
    fake.peekLink.mockClear();
    const other = app.signCookie(await store.createSession(2, 60_000));

    const pending = await app.inject({ url: "/auth/tracker/pending", cookies: { op_sid: other, op_tlink: tcookie! } });
    expect(pending.statusCode).toBe(404);
    expect(pending.json()).toEqual({ error: NOTHING_WAITING });
    expect(fake.peekLink).not.toHaveBeenCalled();

    const confirm = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_sid: other, op_tlink: tcookie! }, headers: json, payload: {} });
    expect(confirm.statusCode).toBe(404);
    expect(confirm.json()).toEqual({ error: NOTHING_WAITING });
    expect(fake.confirmLink).not.toHaveBeenCalled();

    // The session that received the code still sees it and can confirm it, because the other session spent nothing.
    const owner = await app.inject({ method: "GET", url: "/auth/tracker/pending", cookies: { op_sid: sid!, op_tlink: tcookie! } });
    expect(owner.statusCode).toBe(200);
    const linked = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_sid: sid!, op_tlink: tcookie! }, headers: json, payload: {} });
    expect(linked.statusCode).toBe(200);
    expect(fake.confirmLink).toHaveBeenCalledWith(7, "code-1");
  });

  it("confirming a proven identity clears the bridge code cookie and spends the code this session waits with", async () => {
    const { app, fake, signIn, trackerSignIn } = await setup();
    const { tcookie } = await signIn("?tlink=code-1");
    // The proof comes from a second sign-in of the same GitHub account (githubId 7), so it is bound to this session.
    const { sid, proof } = await trackerSignIn();
    const confirm = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: sid!, op_tproof: proof!, op_tlink: tcookie! },
      headers: json,
      payload: {},
    });
    expect(confirm.statusCode).toBe(200);
    expect(fake.linkWithIdentity).toHaveBeenCalledWith(7, { provider: "jira", externalAccountId: "acc-1" });
    expect(fake.cancelLink).toHaveBeenCalledWith("code-1");
    expect(fake.confirmLink).not.toHaveBeenCalled();
    expect(setCookieLines(confirm).some((l) => l.startsWith("op_tlink=;"))).toBe(true);
  });

  it("logout clears the session and every tracker sign-in cookie, so nothing waits past it", async () => {
    const { app, store, signIn } = await setup();
    const { sid, tcookie } = await signIn("?tlink=code-1");
    const logout = await app.inject({ method: "POST", url: "/auth/logout", cookies: { op_sid: sid!, op_tlink: tcookie! }, headers: json, payload: {} });
    expect(logout.statusCode).toBe(204);
    const cleared = setCookieLines(logout).filter((l) => /^op_(sid|tlink|tproof|tstate)=;/.test(l));
    expect(cleared).toHaveLength(4);
    expect(await store.getSessionUser(sid!)).toBeNull();
  });
});

describe("a repeated link key starts no Discord link (R3-query)", () => {
  it("a repeated link key does not throw, starts no link, and sets no link cookie", async () => {
    const { app } = await setup();
    const login = await app.inject({ url: "/auth/github/login?link=first&link=second" });
    expect(login.statusCode).toBe(302);
    const state = new URL(login.headers.location as string).searchParams.get("state");
    const stateCookie = login.cookies.find((c) => c.name === "op_oauth")!;
    const cb = await app.inject({ url: `/auth/github/callback?code=abc&state=${state}`, cookies: { op_oauth: stateCookie.value } });
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe(`${WEB}/`);
    expect(setCookieLines(cb).some((l) => l.startsWith("op_link="))).toBe(false);
  });
});

describe("logout always signs the person out (R5-logout)", () => {
  it("a failing disable still deletes the session, clears every sign-in cookie, and answers 204", async () => {
    const { app, store, signIn } = await setup();
    const { sid, tcookie } = await signIn("?tlink=code-1");
    vi.spyOn(store, "rulesForCreator").mockRejectedValueOnce(Object.assign(new Error("connection lost"), { name: "DatabaseError" }));
    const logout = await app.inject({ method: "POST", url: "/auth/logout", cookies: { op_sid: sid!, op_tlink: tcookie! }, headers: json, payload: {} });
    expect(logout.statusCode).toBe(204);
    expect(await store.getSessionUser(sid!)).toBeNull();
    const cleared = setCookieLines(logout).filter((l) => /^op_(sid|link|tlink|tproof|tstate|oauth)=;/.test(l));
    expect(cleared).toHaveLength(6);
  });
});

describe("the Discord link code belongs to the GitHub session that received it (R5-linkcookie)", () => {
  it("a code received by one session cannot be seen or confirmed by another, and the same session can confirm it", async () => {
    const { app, store, signIn } = await setup();
    const code = await store.createLinkCode("discord-user-1", 60_000);
    const { cb, sid } = await signIn(`?link=${code}`);
    expect(cb.headers.location).toBe(`${WEB}/?linked=confirm`);
    const linkCookie = cb.cookies.find((c) => c.name === "op_link")!.value;

    const other = app.signCookie(await store.createSession(2, 60_000));
    const seen = await app.inject({ url: "/auth/link/pending", cookies: { op_sid: other, op_link: linkCookie } });
    expect(seen.statusCode).toBe(404);
    const refused = await app.inject({ method: "POST", url: "/auth/link/confirm", cookies: { op_sid: other, op_link: linkCookie }, headers: json, payload: {} });
    expect(refused.statusCode).toBe(410);
    // Nothing was spent by the other session: the code still waits for the session that received it.
    expect(await store.peekLinkCode(code)).toBe("discord-user-1");
    expect(await store.githubIdForDiscord("discord-user-1")).toBeNull();

    const owner = await app.inject({ url: "/auth/link/pending", cookies: { op_sid: sid!, op_link: linkCookie } });
    expect(owner.json()).toEqual({ discordUserId: "discord-user-1" });
    const linked = await app.inject({ method: "POST", url: "/auth/link/confirm", cookies: { op_sid: sid!, op_link: linkCookie }, headers: json, payload: {} });
    expect(linked.statusCode).toBe(200);
    expect(await store.githubIdForDiscord("discord-user-1")).toBe(7);
  });

  it("logout clears the Discord link cookie and the sign-in state cookie", async () => {
    const { app, store, signIn } = await setup();
    const code = await store.createLinkCode("discord-user-2", 60_000);
    const { cb, sid } = await signIn(`?link=${code}`);
    const linkCookie = cb.cookies.find((c) => c.name === "op_link")!.value;
    const logout = await app.inject({ method: "POST", url: "/auth/logout", cookies: { op_sid: sid!, op_link: linkCookie }, headers: json, payload: {} });
    expect(logout.statusCode).toBe(204);
    const cleared = setCookieLines(logout).filter((l) => /^op_(link|oauth)=;/.test(l));
    expect(cleared).toHaveLength(2);
  });
});

describe("the Secure flag follows the parsed public URL (R3-secure)", () => {
  it("marks the sign-in cookies Secure for an upper-case HTTPS:// public URL, and not for plain http", async () => {
    const secure = await setup("HTTPS://OP.EXAMPLE.TEST");
    const plain = await setup("http://localhost:3000");
    const secureLine = setCookieLines(await secure.app.inject({ url: "/auth/github/login" })).find((l) => l.startsWith("op_oauth="));
    const plainLine = setCookieLines(await plain.app.inject({ url: "/auth/github/login" })).find((l) => l.startsWith("op_oauth="));
    expect(secureLine).toMatch(/;\s*Secure/i);
    expect(plainLine).toBeDefined();
    expect(plainLine).not.toMatch(/;\s*Secure/i);
  });
});
