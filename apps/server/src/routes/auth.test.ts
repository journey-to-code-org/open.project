import { MemoryStore } from "@open-project/store";
import { TrackerError, type TrackerRuntime } from "@open-project/tracker";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../app";
import { LiveFeed } from "../live-feed";
import { createFakeGitHubPort } from "../testing/fake-github";
import type { TrackerSignInClients } from "./auth";

// The public URL is loopback http, which the tracker's sign-in accepts for its redirect URI (https is the production case).
const API = "http://localhost:3000";
const WEB = "http://web";
const ATLASSIAN = { clientId: "atl-client", clientSecret: "atl-secret" };
const LIVE = { provider: "jira" as const, displayName: "Tracker Person" };
const json = { "content-type": "application/json" };
const NOTHING_WAITING = "No tracker link is waiting. Create the ticket again.";

interface FakeOptions {
  /** What peekLink answers. Null: the code is dead. */
  peek?: { provider: "jira"; displayName: string } | null;
  /** What confirmLink answers. Null: the code is dead. */
  confirm?: { provider: "jira"; requeued: number } | null;
  confirmError?: Error;
  /** What linkWithIdentity answers. */
  identity?: { provider: "jira"; requeued: number };
  identityError?: Error;
}

/** A tracker runtime for the link routes. Only the link methods and the providers are used here. */
function fakeTracker(o: FakeOptions = {}) {
  const peekLink = vi.fn(async (_code: string) => (o.peek === undefined ? LIVE : o.peek));
  const confirmLink = vi.fn(async (_githubId: number, _code: string) => {
    if (o.confirmError) throw o.confirmError;
    return o.confirm === undefined ? { provider: "jira" as const, requeued: 2 } : o.confirm;
  });
  const linkWithIdentity = vi.fn(async (_githubId: number, _identity: { provider: string; externalAccountId: string }) => {
    if (o.identityError) throw o.identityError;
    return o.identity ?? { provider: "jira" as const, requeued: 1 };
  });
  const cancelLink = vi.fn(async (_code: string) => undefined);
  const tracker = { providers: ["jira"], peekLink, confirmLink, linkWithIdentity, cancelLink } as unknown as TrackerRuntime;
  return { tracker, peekLink, confirmLink, linkWithIdentity, cancelLink };
}

/** The Set-Cookie lines of a response, as strings. */
function setCookieLines(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers["set-cookie"];
  return (Array.isArray(raw) ? raw : [raw]).filter((line): line is string => typeof line === "string");
}

/**
 * A fake of Atlassian's sign-in endpoints. The token request answers a token for a code it knows, with the client secret
 * checked, and the profile request answers the account behind that token. Anything else is refused.
 */
function fakeAtlassian(accounts: Record<string, string> = { "good-code": "acc-1", "other-code": "acc-9" }): typeof fetch {
  const reply = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://auth.atlassian.com/oauth/token") {
      const body = JSON.parse(String(init?.body)) as { code?: string; client_secret?: string };
      const account = body.code ? accounts[body.code] : undefined;
      if (body.client_secret !== ATLASSIAN.clientSecret || !account) return reply(400, { error: "invalid_grant" });
      return reply(200, { access_token: `token-${body.code}` });
    }
    if (url === "https://api.atlassian.com/me") {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const account = accounts[(headers.Authorization ?? "").replace("Bearer token-", "")];
      return account ? reply(200, { account_id: account, name: `Name of ${account}` }) : reply(401, {});
    }
    return reply(404, {});
  }) as unknown as typeof fetch;
}

async function setup(tracker: TrackerRuntime | null, extra: { oauth?: TrackerSignInClients } = {}) {
  const store = new MemoryStore();
  const github = createFakeGitHubPort({
    completeLogin: vi.fn(async (code: string) => ({ githubId: code === "ok-2" ? 2 : 7, login: "mikey" })),
  });
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: WEB,
    publicUrl: API,
    tracker,
    oauth: extra.oauth ?? { jira: ATLASSIAN, linear: null },
    oauthFetch: fakeAtlassian(),
  });

  /** Walks the real OAuth redirects for a GitHub sign-in, optionally started by a query (tlink or tstart). */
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

  /** Runs a whole tracker sign-in in one browser: the GitHub sign-in, then the tracker's sign-in, then back here. */
  async function trackerSignIn(o: { tstart?: string; githubCode?: string; trackerCode?: string } = {}) {
    const { cb, sid, tstate } = await signIn(`?tstart=${o.tstart ?? "jira"}`, o.githubCode);
    const trackerState = new URL(cb.headers.location as string).searchParams.get("state");
    const back = await app.inject({
      url: `/auth/tracker/callback?code=${o.trackerCode ?? "good-code"}&state=${trackerState ?? ""}`,
      cookies: { op_sid: sid ?? "", op_tstate: tstate ?? "" },
    });
    return { cb, back, sid, proof: back.cookies.find((c) => c.name === "op_tproof")?.value };
  }

  return { app, store, signIn, trackerSignIn };
}

describe("tracker link sign-in: the one-time code of the bridge (ADR 0012)", () => {
  it("sends a person with a live code to confirm-tracker, holding the code in a signed 15-minute cookie", async () => {
    const { tracker, peekLink } = fakeTracker();
    const { signIn } = await setup(tracker);
    const { cb, tcookie } = await signIn("?tlink=code-1");
    expect(cb.headers.location).toBe(`${WEB}/?linked=confirm-tracker`);
    expect(peekLink).toHaveBeenCalledWith("code-1");
    expect(tcookie).toBeTruthy();
    const line = setCookieLines(cb).find((l) => l.startsWith("op_tlink="));
    expect(line).toMatch(/Max-Age=900/);
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=Lax/);
  });

  it("sends a person with a dead code to tracker-expired, and sets no tracker cookie", async () => {
    const { tracker } = fakeTracker({ peek: null });
    const { signIn } = await setup(tracker);
    const { cb, sid, tcookie } = await signIn("?tlink=dead-code");
    expect(cb.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
    expect(sid).toBeTruthy();
    expect(tcookie).toBeUndefined();
  });

  it("sends tracker links to tracker-expired when no tracker is configured", async () => {
    const { signIn } = await setup(null);
    const { cb, tcookie } = await signIn("?tlink=code-1");
    expect(cb.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
    expect(tcookie).toBeUndefined();
  });

  it("shows the waiting code's account as kind code, and 404 when nothing waits", async () => {
    const { app, signIn } = await setup(fakeTracker().tracker);
    const { sid, tcookie } = await signIn("?tlink=code-1");
    const waiting = await app.inject({ url: "/auth/tracker/pending", cookies: { op_sid: sid!, op_tlink: tcookie! } });
    expect(waiting.statusCode).toBe(200);
    expect(waiting.json()).toEqual({ provider: "jira", displayName: "Tracker Person", kind: "code" });

    const none = await app.inject({ url: "/auth/tracker/pending", cookies: { op_sid: sid! } });
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ error: NOTHING_WAITING });

    const anonymous = await app.inject({ url: "/auth/tracker/pending", cookies: { op_tlink: tcookie! } });
    expect(anonymous.statusCode).toBe(401);
  });

  it("links the code's account once, through the session, a JSON body and the cookie; a second confirm has nothing to use", async () => {
    const { tracker, confirmLink } = fakeTracker();
    const { app, signIn } = await setup(tracker);
    const { sid, tcookie } = await signIn("?tlink=code-1");
    const confirm = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: sid!, op_tlink: tcookie! },
      headers: { ...json, origin: WEB },
      payload: {},
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json()).toEqual({ linked: true, provider: "jira", requeued: 2 });
    expect(confirmLink).toHaveBeenCalledWith(7, "code-1");
    expect(setCookieLines(confirm).some((l) => l.startsWith("op_tlink=;"))).toBe(true);

    // With the cookie cleared there is no code and no proof, so the answer is the not-waiting 404.
    const again = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_sid: sid! }, headers: json, payload: {} });
    expect(again.statusCode).toBe(404);
    expect(again.json()).toEqual({ error: NOTHING_WAITING });
    expect(confirmLink).toHaveBeenCalledOnce();
  });

  it("answers 410 when the code died between sign-in and confirmation", async () => {
    const { tracker, confirmLink } = fakeTracker({ confirm: null });
    const { app, signIn } = await setup(tracker);
    const { sid, tcookie } = await signIn("?tlink=code-1");
    const confirm = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: sid!, op_tlink: tcookie! },
      headers: json,
      payload: {},
    });
    expect(confirm.statusCode).toBe(410);
    expect(confirm.json()).toEqual({ error: "That tracker link expired. Create the ticket again." });
    expect(confirmLink).toHaveBeenCalledOnce();
  });

  it("answers 409 with the fixed message when the code's account belongs to another GitHub account", async () => {
    const { tracker } = fakeTracker({ confirmError: new TrackerError("internal detail", 409) });
    const { app, signIn } = await setup(tracker);
    const { sid, tcookie } = await signIn("?tlink=code-1");
    const confirm = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: sid!, op_tlink: tcookie! },
      headers: json,
      payload: {},
    });
    expect(confirm.statusCode).toBe(409);
    expect(confirm.json()).toEqual({ error: "That tracker account is already linked to another GitHub account." });
    expect(confirm.body).not.toContain("internal detail");
  });

  it("refuses confirmation without a session, without a JSON body, or from another site, and links nothing", async () => {
    const { tracker, confirmLink } = fakeTracker();
    const { app, signIn } = await setup(tracker);
    const { sid, tcookie } = await signIn("?tlink=code-1");
    const cookies = { op_sid: sid!, op_tlink: tcookie! };

    const anonymous = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_tlink: tcookie! }, headers: json, payload: {} });
    expect(anonymous.statusCode).toBe(401);

    const form = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies,
      headers: { "content-type": "text/plain" },
      payload: "x",
    });
    expect(form.statusCode).toBe(415);

    const crossSite = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies,
      headers: { ...json, origin: "https://evil.example" },
      payload: {},
    });
    expect(crossSite.statusCode).toBe(403);
    expect(confirmLink).not.toHaveBeenCalled();
  });

  it("keeps the bridge code cookie when linking fails with a server error, so Try again works (R5-proof-clear)", async () => {
    const { tracker, confirmLink } = fakeTracker();
    confirmLink.mockRejectedValueOnce(new Error("database unavailable"));
    const { app, signIn } = await setup(tracker);
    const { sid, tcookie } = await signIn("?tlink=code-1");
    const cookies = { op_sid: sid!, op_tlink: tcookie! };
    const failed = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies, headers: json, payload: {} });
    expect(failed.statusCode).toBe(500);
    expect(setCookieLines(failed).some((l) => l.startsWith("op_tlink="))).toBe(false);
    const retry = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies, headers: json, payload: {} });
    expect(retry.statusCode).toBe(200);
    expect(confirmLink).toHaveBeenCalledTimes(2);
  });

  it("clears the bridge code cookie when the code died, and when the account belongs to another GitHub account (R5-proof-clear)", async () => {
    const dead = fakeTracker({ confirm: null });
    const deadApp = await setup(dead.tracker);
    const deadSignIn = await deadApp.signIn("?tlink=code-1");
    const gone = await deadApp.app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: deadSignIn.sid!, op_tlink: deadSignIn.tcookie! },
      headers: json,
      payload: {},
    });
    expect(gone.statusCode).toBe(410);
    expect(setCookieLines(gone).some((l) => l.startsWith("op_tlink=;"))).toBe(true);

    const taken = fakeTracker({ confirmError: new TrackerError("internal detail", 409) });
    const takenApp = await setup(taken.tracker);
    const takenSignIn = await takenApp.signIn("?tlink=code-1");
    const conflict = await takenApp.app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: takenSignIn.sid!, op_tlink: takenSignIn.tcookie! },
      headers: json,
      payload: {},
    });
    expect(conflict.statusCode).toBe(409);
    expect(setCookieLines(conflict).some((l) => l.startsWith("op_tlink=;"))).toBe(true);
  });

  it("cancel consumes the waiting code, so a forwarded comment link stops working, and clears every tracker cookie", async () => {
    const { tracker, cancelLink } = fakeTracker();
    const { app, signIn } = await setup(tracker);
    const { tcookie } = await signIn("?tlink=code-1");
    const cancel = await app.inject({ method: "POST", url: "/auth/tracker/cancel", cookies: { op_tlink: tcookie! } });
    expect(cancel.statusCode).toBe(204);
    expect(cancelLink).toHaveBeenCalledWith("code-1");
    const cleared = setCookieLines(cancel).filter((l) => /^op_(tlink|tproof|tstate)=;/.test(l));
    expect(cleared).toHaveLength(3);
  });
});

describe("tracker sign-in in the browser (OAuth identity proof, ADR 0012, D52)", () => {
  it("starts the tracker's sign-in after the GitHub sign-in, with a random state in a 10-minute cookie", async () => {
    const { signIn } = await setup(fakeTracker().tracker);
    const { cb, tstate } = await signIn("?tstart=jira");
    expect(cb.statusCode).toBe(302);
    const location = new URL(cb.headers.location as string);
    expect(`${location.origin}${location.pathname}`).toBe("https://auth.atlassian.com/authorize");
    expect(location.searchParams.get("client_id")).toBe("atl-client");
    expect(location.searchParams.get("redirect_uri")).toBe(`${API}/auth/tracker/callback`);
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(tstate).toBeTruthy();
    const line = setCookieLines(cb).find((l) => l.startsWith("op_tstate="));
    expect(line).toMatch(/Max-Age=600/);
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=Lax/);
  });

  it("ignores a tstart for a tracker with no sign-in client, and an unknown tracker name", async () => {
    const none = await setup(fakeTracker().tracker, { oauth: { jira: null, linear: null } });
    const unconfigured = await none.signIn("?tstart=jira");
    expect(unconfigured.cb.headers.location).toBe(`${WEB}/`);
    expect(unconfigured.tstate).toBeUndefined();

    const unknown = await setup(fakeTracker().tracker);
    const named = await unknown.signIn("?tstart=github");
    expect(named.cb.headers.location).toBe(`${WEB}/`);
    expect(named.tstate).toBeUndefined();
  });

  it("answers tracker-expired when the callback has no GitHub session", async () => {
    const { app, signIn } = await setup(fakeTracker().tracker);
    const { cb, tstate } = await signIn("?tstart=jira");
    const state = new URL(cb.headers.location as string).searchParams.get("state");
    const back = await app.inject({ url: `/auth/tracker/callback?code=good-code&state=${state}`, cookies: { op_tstate: tstate! } });
    expect(back.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
    expect(back.cookies.find((c) => c.name === "op_tproof")).toBeUndefined();
  });

  it("answers tracker-expired for an error from the tracker, a state that does not match, or a missing state cookie", async () => {
    const { app, signIn } = await setup(fakeTracker().tracker);
    const { cb, sid, tstate } = await signIn("?tstart=jira");
    const state = new URL(cb.headers.location as string).searchParams.get("state");
    const cookies = { op_sid: sid!, op_tstate: tstate! };

    const denied = await app.inject({ url: `/auth/tracker/callback?error=access_denied&state=${state}`, cookies });
    expect(denied.headers.location).toBe(`${WEB}/?linked=tracker-expired`);

    const mismatch = await app.inject({ url: "/auth/tracker/callback?code=good-code&state=not-the-state", cookies });
    expect(mismatch.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
    expect(setCookieLines(mismatch).some((l) => l.startsWith("op_tstate=;"))).toBe(true);

    const missing = await app.inject({ url: `/auth/tracker/callback?code=good-code&state=${state}`, cookies: { op_sid: sid! } });
    expect(missing.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
  });

  it("answers tracker-expired when the tracker refuses the code, and the refusal never reaches the browser", async () => {
    const { app, signIn } = await setup(fakeTracker().tracker);
    const { cb, sid, tstate } = await signIn("?tstart=jira");
    const state = new URL(cb.headers.location as string).searchParams.get("state");
    const back = await app.inject({
      url: `/auth/tracker/callback?code=bad-code&state=${state}`,
      cookies: { op_sid: sid!, op_tstate: tstate! },
    });
    expect(back.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
    expect(back.cookies.find((c) => c.name === "op_tproof")).toBeUndefined();
    expect(back.body).toBe("");
  });

  it("a successful sign-in sets a 10-minute proof bound to this GitHub session, and asks the person to confirm", async () => {
    const { trackerSignIn } = await setup(fakeTracker().tracker);
    const { back, proof } = await trackerSignIn();
    expect(back.headers.location).toBe(`${WEB}/?linked=confirm-tracker`);
    expect(proof).toBeTruthy();
    const line = setCookieLines(back).find((l) => l.startsWith("op_tproof="));
    expect(line).toMatch(/Max-Age=600/);
    expect(line).toMatch(/HttpOnly/);
    expect(setCookieLines(back).some((l) => l.startsWith("op_tstate=;"))).toBe(true);
  });

  it("shows the proven account as kind identity, then links it to the session through the confirm POST", async () => {
    const { app, trackerSignIn } = await setup(fakeTracker().tracker);
    const { sid, proof } = await trackerSignIn();
    const pending = await app.inject({ url: "/auth/tracker/pending", cookies: { op_sid: sid!, op_tproof: proof! } });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toEqual({ provider: "jira", displayName: "Name of acc-1", kind: "identity" });
  });

  it("the confirm POST binds the proven account through linkWithIdentity, then the proof is gone", async () => {
    const { tracker, linkWithIdentity } = fakeTracker();
    const { app, trackerSignIn } = await setup(tracker);
    const { sid, proof } = await trackerSignIn();
    const confirm = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: sid!, op_tproof: proof! },
      headers: { ...json, origin: WEB },
      payload: {},
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json()).toEqual({ linked: true, provider: "jira", requeued: 1 });
    expect(linkWithIdentity).toHaveBeenCalledWith(7, { provider: "jira", externalAccountId: "acc-1" });
    expect(setCookieLines(confirm).some((l) => l.startsWith("op_tproof=;"))).toBe(true);

    const again = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_sid: sid! }, headers: json, payload: {} });
    expect(again.statusCode).toBe(404);
    expect(linkWithIdentity).toHaveBeenCalledOnce();
  });

  it("a proof does not bind for another GitHub session, and an expired proof binds nothing", async () => {
    const { tracker, linkWithIdentity } = fakeTracker();
    const { app, store, trackerSignIn } = await setup(tracker);
    const { proof } = await trackerSignIn();
    const otherSid = app.signCookie(await store.createSession(2, 60_000));
    const sameProof = { cookies: { op_sid: otherSid, op_tproof: proof! }, headers: { ...json, origin: WEB }, payload: {} };
    expect((await app.inject({ method: "POST", url: "/auth/tracker/confirm", ...sameProof })).statusCode).toBe(404);
    expect((await app.inject({ url: "/auth/tracker/pending", cookies: sameProof.cookies })).statusCode).toBe(404);

    const expiredValue = app.signCookie(
      JSON.stringify({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada", githubId: 7, expiresAt: Date.now() - 1 }),
    );
    const ownSid = app.signCookie(await store.createSession(7, 60_000));
    const expired = { cookies: { op_sid: ownSid, op_tproof: encodeURIComponent(expiredValue) }, headers: { ...json, origin: WEB }, payload: {} };
    expect((await app.inject({ method: "POST", url: "/auth/tracker/confirm", ...expired })).statusCode).toBe(404);
    expect((await app.inject({ url: "/auth/tracker/pending", cookies: expired.cookies })).statusCode).toBe(404);
    expect(linkWithIdentity).not.toHaveBeenCalled();
  });

  it("answers 409 with the fixed message when the proven account belongs to another GitHub account, and spends the proof", async () => {
    const { tracker, linkWithIdentity } = fakeTracker({ identityError: new TrackerError("internal detail", 409) });
    const { app, trackerSignIn } = await setup(tracker);
    const { sid, proof } = await trackerSignIn();
    const confirm = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      cookies: { op_sid: sid!, op_tproof: proof! },
      headers: json,
      payload: {},
    });
    expect(confirm.statusCode).toBe(409);
    expect(confirm.json()).toEqual({ error: "That tracker account is already linked to another GitHub account." });
    expect(confirm.body).not.toContain("internal detail");
    expect(linkWithIdentity).toHaveBeenCalledOnce();
    expect(setCookieLines(confirm).some((l) => l.startsWith("op_tproof=;"))).toBe(true);
  });

  it("confirm answers 404 when neither a proof nor a code waits, and 401 or 415 or 403 for a bad request", async () => {
    const { tracker, linkWithIdentity, confirmLink } = fakeTracker();
    const { app, store } = await setup(tracker);
    const sid = app.signCookie(await store.createSession(7, 60_000));
    const none = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_sid: sid }, headers: json, payload: {} });
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ error: NOTHING_WAITING });

    expect((await app.inject({ method: "POST", url: "/auth/tracker/confirm", headers: json, payload: {} })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_sid: sid }, headers: { "content-type": "text/plain" }, payload: "x" }))
        .statusCode,
    ).toBe(415);
    expect(
      (await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies: { op_sid: sid }, headers: { ...json, origin: "https://evil.example" }, payload: {} }))
        .statusCode,
    ).toBe(403);
    expect(linkWithIdentity).not.toHaveBeenCalled();
    expect(confirmLink).not.toHaveBeenCalled();
  });

  it("cancel on a proof clears the proof and the state, and links nothing", async () => {
    const { tracker, linkWithIdentity, cancelLink } = fakeTracker();
    const { app, trackerSignIn } = await setup(tracker);
    const { proof } = await trackerSignIn();
    const cancel = await app.inject({ method: "POST", url: "/auth/tracker/cancel", cookies: { op_tproof: proof! } });
    expect(cancel.statusCode).toBe(204);
    expect(setCookieLines(cancel).some((l) => l.startsWith("op_tproof=;"))).toBe(true);
    expect(setCookieLines(cancel).some((l) => l.startsWith("op_tstate=;"))).toBe(true);
    expect(linkWithIdentity).not.toHaveBeenCalled();
    expect(cancelLink).not.toHaveBeenCalled();
  });

  it("keeps the proof when linking fails with a server error, so Try again works (R5-proof-clear)", async () => {
    const { tracker, linkWithIdentity } = fakeTracker();
    linkWithIdentity.mockRejectedValueOnce(new Error("database unavailable"));
    const { app, trackerSignIn } = await setup(tracker);
    const { sid, proof } = await trackerSignIn();
    const cookies = { op_sid: sid!, op_tproof: proof! };
    const failed = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies, headers: json, payload: {} });
    expect(failed.statusCode).toBe(500);
    expect(setCookieLines(failed).some((l) => l.startsWith("op_tproof="))).toBe(false);
    const retry = await app.inject({ method: "POST", url: "/auth/tracker/confirm", cookies, headers: json, payload: {} });
    expect(retry.statusCode).toBe(200);
    expect(linkWithIdentity).toHaveBeenCalledTimes(2);
  });

  it("refuses a tracker sign-in that comes back into a different GitHub session, and binds nothing (R5-tstate)", async () => {
    const { app, store, signIn } = await setup(fakeTracker().tracker);
    const { cb, tstate } = await signIn("?tstart=jira");
    const state = new URL(cb.headers.location as string).searchParams.get("state");
    const other = app.signCookie(await store.createSession(2, 60_000));
    const back = await app.inject({ url: `/auth/tracker/callback?code=good-code&state=${state}`, cookies: { op_sid: other, op_tstate: tstate! } });
    expect(back.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
    expect(back.cookies.find((c) => c.name === "op_tproof")).toBeUndefined();
    expect(setCookieLines(back).some((l) => l.startsWith("op_tstate=;"))).toBe(true);
  });

  it("the tracker callback with no tracker runtime is expired, so nothing is bound", async () => {
    const { app, signIn } = await setup(null);
    const { cb, sid, tstate } = await signIn("?tstart=jira");
    const trackerState = new URL(cb.headers.location as string).searchParams.get("state");
    const back = await app.inject({
      url: `/auth/tracker/callback?code=good-code&state=${trackerState}`,
      cookies: { op_sid: sid!, op_tstate: tstate! },
    });
    expect(back.headers.location).toBe(`${WEB}/?linked=tracker-expired`);
    expect(back.cookies.find((c) => c.name === "op_tproof")).toBeUndefined();
  });
});
