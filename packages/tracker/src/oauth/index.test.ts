import { afterEach, describe, expect, it, vi } from "vitest";
import { TrackerError } from "../types";
import { OAUTH_PROVIDERS, authorizeUrl, exchangeCodeForIdentity, type OAuthConfig } from "./index";

const CONFIG: OAuthConfig = { clientId: "client-id-123", clientSecret: "client-secret-xyz" };
const REDIRECT = "https://open.example.com/auth/tracker/callback";
const LOOPBACK_REDIRECT = "http://localhost:3000/auth/tracker/callback";

const ATLASSIAN_TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const ATLASSIAN_ME_URL = "https://api.atlassian.com/me";
const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
  signal: AbortSignal | null | undefined;
}

type Reply = { status?: number; json?: unknown; text?: string };

/** Records every call and answers from a route. A route may return an Error, which the fake throws. No network. */
function fakeFetch(route: (call: RecordedCall) => Reply | Error): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
      signal: init?.signal,
    };
    calls.push(call);
    const reply = route(call);
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    const payload = reply.text ?? (reply.json === undefined ? null : JSON.stringify(reply.json));
    return new Response(status === 204 ? null : payload, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchFn, calls };
}

/** A fetch that never answers on its own. It rejects when its signal aborts, as the real one does on a timeout. */
const hangingFetch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) reject(signal.reason);
    else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  })) as typeof fetch;

/** The error a promise rejects with. Fails the test when the promise resolves. */
async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

/** The error a synchronous call throws. Fails the test when it returns. */
function thrownBy(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

function jsonBody(call: RecordedCall | undefined): unknown {
  return JSON.parse(call?.body ?? "null") as unknown;
}

function expectTrackerError(error: unknown, message: string, status: number | null): void {
  expect(error).toBeInstanceOf(TrackerError);
  expect(error).toMatchObject({ message, status });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OAUTH_PROVIDERS", () => {
  it("lists the two identity providers", () => {
    expect(OAUTH_PROVIDERS).toEqual(["jira", "linear"]);
  });
});

describe("authorizeUrl", () => {
  it("builds the Atlassian authorize URL with every parameter, in order", () => {
    expect(authorizeUrl("jira", CONFIG, REDIRECT, "state-abc")).toBe(
      "https://auth.atlassian.com/authorize?audience=api.atlassian.com&client_id=client-id-123&scope=read:me" +
        "&redirect_uri=https%3A%2F%2Fopen.example.com%2Fauth%2Ftracker%2Fcallback&state=state-abc" +
        "&response_type=code&prompt=consent",
    );
  });

  it("builds the Linear authorize URL with every parameter, in order", () => {
    expect(authorizeUrl("linear", CONFIG, REDIRECT, "state-abc")).toBe(
      "https://linear.app/oauth/authorize?client_id=client-id-123" +
        "&redirect_uri=https%3A%2F%2Fopen.example.com%2Fauth%2Ftracker%2Fcallback" +
        "&response_type=code&scope=read&state=state-abc",
    );
  });

  it("encodes the state so that it reads back unchanged", () => {
    const state = "a b&c=d/e?f";
    for (const provider of OAUTH_PROVIDERS) {
      const url = new URL(authorizeUrl(provider, CONFIG, REDIRECT, state));
      expect(url.searchParams.get("state")).toBe(state);
      expect(url.search).toContain("state=a%20b%26c%3Dd%2Fe%3Ff");
    }
  });

  it("never puts the client secret in the URL", () => {
    for (const provider of OAUTH_PROVIDERS) {
      expect(authorizeUrl(provider, CONFIG, REDIRECT, "s")).not.toContain(CONFIG.clientSecret);
    }
  });

  it("accepts an https redirect, and the loopback addresses that tests use", () => {
    expect(() => authorizeUrl("jira", CONFIG, LOOPBACK_REDIRECT, "s")).not.toThrow();
    expect(() => authorizeUrl("linear", CONFIG, "http://127.0.0.1/cb", "s")).not.toThrow();
  });

  it.each([
    ["plain http on a real host", "http://open.example.com/auth/tracker/callback"],
    ["a host that only starts with localhost", "http://localhost.example.com/callback"],
    ["a value with no scheme", "open.example.com/callback"],
    ["an https value with no host", "https://"],
    ["a value that is not a URL", "not a url"],
  ])("refuses a redirect URI that is %s", (_label, redirectUri) => {
    expectTrackerError(thrownBy(() => authorizeUrl("jira", CONFIG, redirectUri, "s")), "redirect URI must use https", null);
  });
});

describe("exchangeCodeForIdentity, Atlassian (jira)", () => {
  const me = (profile: Record<string, unknown>) => (call: RecordedCall): Reply => {
    if (call.url === ATLASSIAN_TOKEN_URL) return { json: { access_token: "tok-atl-123", expires_in: 3600 } };
    if (call.url === ATLASSIAN_ME_URL) return { json: profile };
    return { status: 404 };
  };

  it("exchanges the code as JSON, then reads the account with the bearer token", async () => {
    const { fetchFn, calls } = fakeFetch(me({ account_id: "5d-acct-1", name: "Ada Lovelace", nickname: "ada" }));
    const identity = await exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "code-from-redirect", fetchFn);

    expect(identity).toEqual({ provider: "jira", externalAccountId: "5d-acct-1", displayName: "Ada Lovelace" });
    expect(calls).toHaveLength(2);
    const [token, account] = calls;
    expect(token).toMatchObject({ method: "POST", url: ATLASSIAN_TOKEN_URL });
    expect(token?.headers.get("content-type")).toBe("application/json");
    expect(jsonBody(token)).toEqual({
      grant_type: "authorization_code",
      client_id: CONFIG.clientId,
      client_secret: CONFIG.clientSecret,
      code: "code-from-redirect",
      redirect_uri: REDIRECT,
    });
    expect(account).toMatchObject({ method: "GET", url: ATLASSIAN_ME_URL });
    expect(account?.headers.get("authorization")).toBe("Bearer tok-atl-123");
    expect(account?.body).toBeUndefined();
  });

  it("returns no token, and gives every request a signal", async () => {
    const { fetchFn, calls } = fakeFetch(me({ account_id: "5d-acct-1", name: "Ada" }));
    const identity = await exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", fetchFn);
    expect(Object.keys(identity).sort()).toEqual(["displayName", "externalAccountId", "provider"]);
    expect(JSON.stringify(identity)).not.toContain("tok-atl-123");
    for (const call of calls) expect(call.signal).toBeInstanceOf(AbortSignal);
  });

  it("falls back to the nickname when the name is blank, then to a generic name", async () => {
    const withNickname = fakeFetch(me({ account_id: "a1", name: "   ", nickname: "ada" }));
    await expect(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", withNickname.fetchFn)).resolves.toMatchObject({
      displayName: "ada",
    });
    const neither = fakeFetch(me({ account_id: "a1", nickname: "" }));
    await expect(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", neither.fetchFn)).resolves.toMatchObject({
      displayName: "a Jira user",
    });
  });

  it("trims the display name and cuts it to 120 characters", async () => {
    const { fetchFn } = fakeFetch(me({ account_id: "a1", name: `  ${"n".repeat(300)}  ` }));
    const identity = await exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", fetchFn);
    expect(identity.displayName).toBe("n".repeat(120));
  });

  it("refuses an answer with no access token", async () => {
    const { fetchFn } = fakeFetch(() => ({ json: { token_type: "bearer" } }));
    expectTrackerError(
      await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", fetchFn)),
      "Atlassian sign-in did not return a token",
      null,
    );
  });

  it("refuses an account reply with no account id, naming the step", async () => {
    const { fetchFn } = fakeFetch((call) =>
      call.url === ATLASSIAN_TOKEN_URL ? { json: { access_token: "t" } } : { json: { name: "Ada" } },
    );
    expectTrackerError(
      await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", fetchFn)),
      "Atlassian account lookup did not return an account id",
      null,
    );
  });

  it("names the token step on a refusal, and never echoes the reply, the code or the secret", async () => {
    const { fetchFn } = fakeFetch(() => ({ status: 400, text: "invalid_grant for the-code-value and client-secret-xyz" }));
    const error = await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "the-code-value", fetchFn));
    expectTrackerError(error, "Atlassian token exchange failed", 400);
    expect((error as Error).message).not.toMatch(/invalid_grant|the-code-value|client-secret-xyz/);
  });

  it("names the account step on a refused lookup, and never echoes the reply", async () => {
    const { fetchFn } = fakeFetch((call) =>
      call.url === ATLASSIAN_TOKEN_URL ? { json: { access_token: "t" } } : { status: 401, text: "unauthorized token t" },
    );
    const error = await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", fetchFn));
    expectTrackerError(error, "Atlassian account lookup failed", 401);
    expect((error as Error).message).not.toContain("unauthorized");
  });

  it("turns a network failure into a TrackerError with no status and no cause text", async () => {
    const { fetchFn } = fakeFetch(() => new Error("connect ECONNREFUSED auth.atlassian.com secret-leak"));
    const error = await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", fetchFn));
    expectTrackerError(error, "Atlassian token exchange failed", null);
    expect((error as Error).message).not.toContain("secret-leak");
  });

  it("treats a reply that is not JSON as a failed step with no status", async () => {
    const { fetchFn } = fakeFetch(() => ({ text: "<html>not json</html>" }));
    const error = await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", fetchFn));
    expectTrackerError(error, "Atlassian token exchange returned an invalid response", null);
    expect((error as Error).message).not.toContain("html");
  });

  it("a request that times out is a TrackerError, and each request asks for a 15 second timeout", async () => {
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")));
    const error = await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, REDIRECT, "c", hangingFetch));
    expectTrackerError(error, "Atlassian token exchange timed out", null);
    expect(timeout).toHaveBeenCalledWith(15_000);
  });

  it("refuses a non-https redirect before any request is made", async () => {
    const { fetchFn, calls } = fakeFetch(me({ account_id: "a1" }));
    const error = await rejectionOf(exchangeCodeForIdentity("jira", CONFIG, "http://open.example.com/cb", "c", fetchFn));
    expectTrackerError(error, "redirect URI must use https", null);
    expect(calls).toHaveLength(0);
  });
});

describe("exchangeCodeForIdentity, Linear (linear)", () => {
  const linear = (viewer: unknown) => (call: RecordedCall): Reply => {
    if (call.url === LINEAR_TOKEN_URL) return { json: { access_token: "tok-lin-456", token_type: "Bearer" } };
    if (call.url === LINEAR_GRAPHQL_URL) return { json: { data: { viewer } } };
    return { status: 404 };
  };

  it("exchanges the code as a form, then asks GraphQL for the viewer with the bearer token", async () => {
    const { fetchFn, calls } = fakeFetch(linear({ id: "user-uuid-9", name: "Grace Hopper" }));
    const identity = await exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "code-from-redirect", fetchFn);

    expect(identity).toEqual({ provider: "linear", externalAccountId: "user-uuid-9", displayName: "Grace Hopper" });
    const [token, viewer] = calls;
    expect(token).toMatchObject({ method: "POST", url: LINEAR_TOKEN_URL });
    expect(token?.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(token?.body ?? ""))).toEqual({
      grant_type: "authorization_code",
      code: "code-from-redirect",
      redirect_uri: REDIRECT,
      client_id: CONFIG.clientId,
      client_secret: CONFIG.clientSecret,
    });
    expect(viewer).toMatchObject({ method: "POST", url: LINEAR_GRAPHQL_URL });
    expect(viewer?.headers.get("authorization")).toBe("Bearer tok-lin-456");
    expect(jsonBody(viewer)).toEqual({ query: "query { viewer { id name } }" });
    for (const call of calls) expect(call.signal).toBeInstanceOf(AbortSignal);
  });

  it("falls back to a generic name when the viewer has none", async () => {
    const { fetchFn } = fakeFetch(linear({ id: "u1", name: null }));
    await expect(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", fetchFn)).resolves.toEqual({
      provider: "linear",
      externalAccountId: "u1",
      displayName: "a Linear user",
    });
  });

  it("trims the display name and cuts it to 120 characters", async () => {
    const { fetchFn } = fakeFetch(linear({ id: "u1", name: ` ${"g".repeat(300)} ` }));
    const identity = await exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", fetchFn);
    expect(identity.displayName).toBe("g".repeat(120));
  });

  it("refuses an answer with no access token", async () => {
    const { fetchFn } = fakeFetch(() => ({ json: {} }));
    expectTrackerError(
      await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", fetchFn)),
      "Linear sign-in did not return a token",
      null,
    );
  });

  it("refuses a GraphQL error, naming the step and echoing no message", async () => {
    const { fetchFn } = fakeFetch((call) =>
      call.url === LINEAR_TOKEN_URL
        ? { json: { access_token: "t" } }
        : { json: { errors: [{ message: "Issue ABC-1 secret title" }] } },
    );
    const error = await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", fetchFn));
    expectTrackerError(error, "Linear viewer lookup returned an error", null);
    expect((error as Error).message).not.toMatch(/ABC-1|secret title/);
  });

  it("refuses a viewer with no id, naming the step", async () => {
    const { fetchFn } = fakeFetch(linear({ name: "Grace Hopper" }));
    expectTrackerError(
      await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", fetchFn)),
      "Linear viewer lookup did not return an id",
      null,
    );
  });

  it("names the token step on a refusal, and never echoes the reply or the secret", async () => {
    const { fetchFn } = fakeFetch(() => ({ status: 401, text: "bad code the-code-value client-secret-xyz" }));
    const error = await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "the-code-value", fetchFn));
    expectTrackerError(error, "Linear token exchange failed", 401);
    expect((error as Error).message).not.toMatch(/the-code-value|client-secret-xyz|bad code/);
  });

  it("names the viewer step on a refused GraphQL request", async () => {
    const { fetchFn } = fakeFetch((call) =>
      call.url === LINEAR_TOKEN_URL ? { json: { access_token: "t" } } : { status: 500, text: "server echo" },
    );
    expectTrackerError(
      await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", fetchFn)),
      "Linear viewer lookup failed",
      500,
    );
  });

  it("a request that times out is a TrackerError, and each request asks for a 15 second timeout", async () => {
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")));
    const error = await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", hangingFetch));
    expectTrackerError(error, "Linear token exchange timed out", null);
    expect(timeout).toHaveBeenCalledWith(15_000);
  });

  it("an aborted GraphQL request is reported as a timeout of its own step", async () => {
    const { fetchFn } = fakeFetch((call) =>
      call.url === LINEAR_TOKEN_URL ? { json: { access_token: "t" } } : Object.assign(new Error("aborted"), { name: "AbortError" }),
    );
    expectTrackerError(
      await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, REDIRECT, "c", fetchFn)),
      "Linear viewer lookup timed out",
      null,
    );
  });

  it("accepts the loopback redirect that tests use", async () => {
    const { fetchFn } = fakeFetch(linear({ id: "u1", name: "Grace" }));
    await expect(exchangeCodeForIdentity("linear", CONFIG, LOOPBACK_REDIRECT, "c", fetchFn)).resolves.toMatchObject({
      externalAccountId: "u1",
    });
  });

  it("refuses a plain http redirect before any request is made", async () => {
    const { fetchFn, calls } = fakeFetch(linear({ id: "u1" }));
    const error = await rejectionOf(exchangeCodeForIdentity("linear", CONFIG, "http://open.example.com/cb", "c", fetchFn));
    expectTrackerError(error, "redirect URI must use https", null);
    expect(calls).toHaveLength(0);
  });
});
