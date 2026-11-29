// Identity proof for Jira and Linear accounts (ADR 0012, D52). A person links a tracker account by signing in to that
// tracker in the same browser that is signed in to GitHub. The tracker tells us which account signed in, and nobody
// else can complete that sign-in. The token is used once and never stored, logged or returned. Every request has a
// 15 second timeout and goes through fetchFn. Errors name the step only: a reply body can echo the code or the token.
import { TrackerError } from "../types";

export type OAuthProvider = "jira" | "linear";

/** The OAuth client of one tracker application. Read from the environment by the server, never logged. */
export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
}

/** The tracker account that signed in. externalAccountId is the id the tracker's webhooks use for the same person. */
export interface OAuthIdentity {
  provider: OAuthProvider;
  externalAccountId: string;
  displayName: string;
}

export const OAUTH_PROVIDERS: readonly OAuthProvider[] = ["jira", "linear"];

const REQUEST_TIMEOUT_MS = 15_000;
const DISPLAY_NAME_MAX_CHARS = 120;
const REDIRECT_MESSAGE = "redirect URI must use https";
/** Plain http is allowed only for these hosts, so tests can use a local redirect. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

const ATLASSIAN_AUTHORIZE_URL = "https://auth.atlassian.com/authorize";
const ATLASSIAN_TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const ATLASSIAN_ME_URL = "https://api.atlassian.com/me";
const LINEAR_AUTHORIZE_URL = "https://linear.app/oauth/authorize";
const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const LINEAR_VIEWER_QUERY = "query { viewer { id name } }";

/** The URL that starts the tracker's sign-in. The state must be random and is checked on the way back. */
export function authorizeUrl(provider: OAuthProvider, config: OAuthConfig, redirectUri: string, state: string): string {
  requireRedirectUri(redirectUri);
  const clientId = encodeURIComponent(config.clientId);
  const redirect = encodeURIComponent(redirectUri);
  const stateParam = encodeURIComponent(state);
  if (provider === "jira") {
    return (
      `${ATLASSIAN_AUTHORIZE_URL}?audience=api.atlassian.com&client_id=${clientId}&scope=read:me` +
      `&redirect_uri=${redirect}&state=${stateParam}&response_type=code&prompt=consent`
    );
  }
  if (provider === "linear") {
    return (
      `${LINEAR_AUTHORIZE_URL}?client_id=${clientId}&redirect_uri=${redirect}` +
      `&response_type=code&scope=read&state=${stateParam}`
    );
  }
  throw new TrackerError("unknown tracker for sign-in", null);
}

/**
 * Exchanges the code the tracker returned for a token, asks the tracker who the token belongs to, and returns that
 * identity. The token is used once and never stored. Throws TrackerError on any refusal; the message names the step
 * only and never echoes a response body.
 */
export async function exchangeCodeForIdentity(
  provider: OAuthProvider,
  config: OAuthConfig,
  redirectUri: string,
  code: string,
  fetchFn: typeof fetch = fetch,
): Promise<OAuthIdentity> {
  requireRedirectUri(redirectUri);
  if (provider === "jira") return exchangeAtlassian(config, redirectUri, code, fetchFn);
  if (provider === "linear") return exchangeLinear(config, redirectUri, code, fetchFn);
  throw new TrackerError("unknown tracker for sign-in", null);
}

/** Atlassian: a JSON token request, then GET /me with the bearer token. */
async function exchangeAtlassian(
  config: OAuthConfig,
  redirectUri: string,
  code: string,
  fetchFn: typeof fetch,
): Promise<OAuthIdentity> {
  const tokenReply = await send(fetchFn, "Atlassian token exchange", ATLASSIAN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });
  const token = accessTokenOf(tokenReply);
  if (token === null) throw new TrackerError("Atlassian sign-in did not return a token", null);

  const profile = await send(fetchFn, "Atlassian account lookup", ATLASSIAN_ME_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  const accountId = nonBlankString(fieldOf(profile, "account_id"));
  if (accountId === null) throw new TrackerError("Atlassian account lookup did not return an account id", null);
  return {
    provider: "jira",
    externalAccountId: accountId,
    displayName: displayNameOf([fieldOf(profile, "name"), fieldOf(profile, "nickname")], "a Jira user"),
  };
}

/** Linear: a form-encoded token request, then the viewer query over GraphQL with the bearer token. */
async function exchangeLinear(
  config: OAuthConfig,
  redirectUri: string,
  code: string,
  fetchFn: typeof fetch,
): Promise<OAuthIdentity> {
  const tokenReply = await send(fetchFn, "Linear token exchange", LINEAR_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }).toString(),
  });
  const token = accessTokenOf(tokenReply);
  if (token === null) throw new TrackerError("Linear sign-in did not return a token", null);

  const reply = await send(fetchFn, "Linear viewer lookup", LINEAR_GRAPHQL_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query: LINEAR_VIEWER_QUERY }),
  });
  // GraphQL can answer with errors: the step fails, and the messages are never copied into the error.
  if (hasGraphQLErrors(reply)) throw new TrackerError("Linear viewer lookup returned an error", null);
  const viewer = objectAt(objectAt(reply, "data"), "viewer");
  const viewerId = nonBlankString(fieldOf(viewer, "id"));
  if (viewerId === null) throw new TrackerError("Linear viewer lookup did not return an id", null);
  return {
    provider: "linear",
    externalAccountId: viewerId,
    displayName: displayNameOf([fieldOf(viewer, "name")], "a Linear user"),
  };
}

/**
 * One request. A refusal throws TrackerError with the status and the step's name; the reply body is dropped unread.
 * redirect: "error" stops a redirect from carrying the secret or the token to another host.
 */
async function send(
  fetchFn: typeof fetch,
  step: string,
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw transportError(err, step);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new TrackerError(`${step} failed`, response.status);
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new TrackerError(`${step} returned an invalid response`, null);
  }
}

/** A fixed message only. A fetch error can name the host or carry the request, so its own text is dropped. */
function transportError(err: unknown, step: string): TrackerError {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  const timedOut = name === "TimeoutError" || name === "AbortError";
  return new TrackerError(timedOut ? `${step} timed out` : `${step} failed`, null);
}

/** https, or plain http on a loopback host. Anything else, or a value that is not a URL, is refused. */
function requireRedirectUri(redirectUri: string): void {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    throw new TrackerError(REDIRECT_MESSAGE, null);
  }
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) throw new TrackerError(REDIRECT_MESSAGE, null);
}

function accessTokenOf(reply: unknown): string | null {
  return nonBlankString(fieldOf(reply, "access_token"));
}

/** True when the reply carries GraphQL errors. An absent or empty errors list is not a failure. */
function hasGraphQLErrors(reply: unknown): boolean {
  const errors = fieldOf(reply, "errors");
  if (errors === undefined || errors === null) return false;
  return !(Array.isArray(errors) && errors.length === 0);
}

/**
 * The first candidate that is a non-blank string, trimmed and cut to 120 characters. Characters are code points, so a
 * cut never splits a surrogate pair. Falls back when no candidate is usable.
 */
function displayNameOf(candidates: unknown[], fallback: string): string {
  for (const candidate of candidates) {
    const name = nonBlankString(candidate)?.trim();
    if (name) return Array.from(name).slice(0, DISPLAY_NAME_MAX_CHARS).join("");
  }
  return fallback;
}

function nonBlankString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** The value at a key of a JSON object, or undefined when the value is not an object or the key is absent. */
function fieldOf(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

/** The object at a key, or an empty object when it is missing or not an object. */
function objectAt(value: unknown, key: string): Record<string, unknown> {
  const found = fieldOf(value, key);
  return isRecord(found) ? found : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
