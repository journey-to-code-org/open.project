import { randomId, type Store } from "@open-project/store";
import {
  authorizeUrl,
  exchangeCodeForIdentity,
  TrackerError,
  type OAuthConfig,
  type OAuthIdentity,
  type OAuthProvider,
  type TrackerRuntime,
} from "@open-project/tracker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { disableCreatorWork, SIGNED_OUT_REASON } from "../installations";
import type { LiveFeed } from "../live-feed";
import type { GitHubPort } from "../ports";

export const SESSION_COOKIE = "op_sid";
const STATE_COOKIE = "op_oauth";
/**
 * The unconsumed /link code waiting for the signed-in person's confirmation, as JSON {code, githubId}. Only the GitHub
 * session that received it can see or confirm it (R5-linkcookie).
 */
const LINK_COOKIE = "op_link";
/**
 * The unconsumed bridge link code (ADR 0012), with the GitHub id of the session that received it. Only that session can see,
 * confirm or spend the code (R3-cookie). The bridge has no identity provider, so the code is sent in a ticket comment that
 * the tool's readers can see. That is a documented limitation of the bridge (ADR 0012). Kept for the code's 15 minutes.
 */
const TRACKER_LINK_COOKIE = "op_tlink";
const TRACKER_LINK_MAX_AGE_S = 900;
/**
 * A tracker sign-in in flight (ADR 0012, D52): a random state, the tracker it was started for, and the GitHub session that
 * started it (R5-tstate). It is set when the GitHub sign-in completes, read when the tracker sends the browser back, and
 * cleared either way.
 */
const TRACKER_STATE_COOKIE = "op_tstate";
/** The tracker account that a sign-in proved, waiting for the person's confirmation. It is bound to one GitHub session. */
const TRACKER_PROOF_COOKIE = "op_tproof";
/** How long a tracker sign-in state and a proof stay valid: ten minutes. */
const TRACKER_SIGN_IN_MAX_AGE_S = 600;
const SESSION_TTL_MS = 30 * 24 * 3_600_000;
/** Every cookie a sign-in leaves in this browser. Logout clears all of them, so none outlives the session (R5-logout). */
const SIGN_IN_COOKIES = [SESSION_COOKIE, STATE_COOKIE, LINK_COOKIE, TRACKER_LINK_COOKIE, TRACKER_PROOF_COOKIE, TRACKER_STATE_COOKIE];

const ALREADY_LINKED = "That tracker account is already linked to another GitHub account.";
const NOTHING_WAITING = "No tracker link is waiting. Create the ticket again.";

declare module "fastify" {
  interface FastifyRequest {
    githubId: number | null;
  }
}

/** The sign-in client of each tracker (ADR 0012, D52). Null for a tracker means its creators cannot sign in to it here. */
export interface TrackerSignInClients {
  jira: OAuthConfig | null;
  linear: OAuthConfig | null;
}

export interface AuthOptions {
  store: Store;
  github: GitHubPort;
  feed: LiveFeed;
  webUrl: string;
  /** The server's public URL. A tracker sign-in returns to <publicUrl>/auth/tracker/callback (ADR 0012, D52). */
  publicUrl: string;
  secureCookies: boolean;
  /** The tracker runtime (ADR 0012). Null or absent: a tracker link is reported as expired. */
  tracker?: TrackerRuntime | null;
  /** The sign-in clients. Absent or null for a tracker: its sign-in is not offered, and a tstart for it is ignored. */
  oauth?: TrackerSignInClients;
  /** The fetch that the tracker's sign-in calls. Tests pass a fake; the default is the global fetch. */
  oauthFetch?: typeof fetch;
}

/**
 * GitHub OAuth (user-to-server) sign-in, used by the web app, by Discord's /link and by tracker links (ADR 0012).
 * The resulting token is what every interface acts with, so GitHub stays the permission authority.
 */
export async function authRoutes(app: FastifyInstance, opts: AuthOptions) {
  const cookieBase = { path: "/", httpOnly: true, sameSite: "lax" as const, secure: opts.secureCookies, signed: true };
  const clients: TrackerSignInClients = opts.oauth ?? { jira: null, linear: null };
  const fetchFn = opts.oauthFetch ?? fetch;
  const trackerCallback = `${opts.publicUrl.replace(/\/+$/, "")}/auth/tracker/callback`;

  app.get<{ Querystring: { link?: string; tlink?: string; tstart?: string } }>("/auth/github/login", async (req, reply) => {
    const state = randomId(16);
    // A repeated query key arrives as an array, which is not a code, so it is ignored (R3-query). The same holds for both codes.
    const link = typeof req.query.link === "string" ? req.query.link : null;
    const tlink = typeof req.query.tlink === "string" ? req.query.tlink : null;
    // A tracker sign-in starts only for a tracker that has a sign-in client. Any other value is ignored (ADR 0012, D52).
    const tstart = signInFor(req.query.tstart, clients)?.provider ?? null;
    reply.setCookie(STATE_COOKIE, JSON.stringify({ state, link, tlink, tstart }), { ...cookieBase, maxAge: 600 });
    return reply.redirect(opts.github.authorizeUrl(state));
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/auth/github/callback", async (req, reply) => {
    const raw = req.cookies[STATE_COOKIE];
    const unsigned = raw ? req.unsignCookie(raw) : null;
    reply.clearCookie(STATE_COOKIE, { path: "/" });
    let saved: { state: string; link: string | null; tlink?: string | null; tstart?: unknown } | null = null;
    try {
      saved = unsigned?.valid && unsigned.value ? JSON.parse(unsigned.value) : null;
    } catch {
      saved = null;
    }
    if (req.query.error) return reply.redirect(`${opts.webUrl}/?error=${encodeURIComponent(req.query.error)}`);
    if (!saved || !req.query.code || req.query.state !== saved.state) {
      return reply.code(400).send({ error: "Invalid or expired sign-in attempt. Start again." });
    }

    const { githubId } = await opts.github.completeLogin(req.query.code);
    // The callback never links (security finding: a /link URL forwarded to someone else, or a page that
    // redirects a signed-in victim to it, would otherwise link the requester's Discord account to the
    // victim's GitHub account with no prompt). The code is kept, unconsumed, in a cookie of the browser
    // that completed sign-in, and the web app asks the person to confirm with POST /auth/link/confirm.
    let pending = false;
    if (saved.link && (await opts.store.peekLinkCode(saved.link))) {
      // The code is bound to the GitHub session that receives it (R5-linkcookie), as the bridge code is.
      const entry: BoundCode = { code: saved.link, githubId };
      reply.setCookie(LINK_COOKIE, JSON.stringify(entry), { ...cookieBase, maxAge: 600 });
      pending = true;
    }
    const sid = await opts.store.createSession(githubId, SESSION_TTL_MS);
    reply.setCookie(SESSION_COOKIE, sid, { ...cookieBase, maxAge: SESSION_TTL_MS / 1000 });
    // A tracker sign-in begins once the GitHub session is set (ADR 0012, D52). Its state is bound to this session (R5-tstate).
    const tracker = signInFor(saved.tstart, clients);
    if (tracker) return beginTrackerSignIn(reply, tracker.provider, tracker.client, githubId);
    if (pending) return reply.redirect(`${opts.webUrl}/?linked=confirm`);
    // The tracker code is checked here and consumed only by POST /auth/tracker/confirm, as the Discord code is.
    if (saved.tlink) {
      const waiting = opts.tracker ? await opts.tracker.peekLink(saved.tlink) : null;
      if (!waiting) return reply.redirect(`${opts.webUrl}/?linked=tracker-expired`);
      // The code is bound to the GitHub session that received it (identity #4), so a forwarded link is no use to anyone else.
      const entry: BoundCode = { code: saved.tlink, githubId };
      reply.setCookie(TRACKER_LINK_COOKIE, JSON.stringify(entry), { ...cookieBase, maxAge: TRACKER_LINK_MAX_AGE_S });
      return reply.redirect(`${opts.webUrl}/?linked=confirm-tracker`);
    }
    return reply.redirect(`${opts.webUrl}/${saved.link ? "?linked=expired" : ""}`);
  });

  /** The Discord account waiting to be linked in this browser, shown on the confirm prompt. */
  app.get("/auth/link/pending", async (req, reply) => {
    if (req.githubId === null) return reply.code(401).send({ error: "Sign in with GitHub" });
    const code = boundCodeFor(req, LINK_COOKIE);
    const discordUserId = code ? await opts.store.peekLinkCode(code) : null;
    if (!discordUserId) return reply.code(404).send({ error: "No Discord link is waiting. Run /link again." });
    return { discordUserId };
  });

  /**
   * Links the waiting Discord account to the signed-in GitHub account. It needs the session, a JSON body
   * and the same-origin check in app.ts, and only here is the code consumed.
   */
  app.post("/auth/link/confirm", async (req, reply) => {
    if (req.githubId === null) return reply.code(401).send({ error: "Sign in with GitHub" });
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
      return reply.code(415).send({ error: "Send the request as application/json" });
    }
    // The code counts only for the session that received it (R5-linkcookie). The cookie is spent either way.
    const code = boundCodeFor(req, LINK_COOKIE);
    reply.clearCookie(LINK_COOKIE, { path: "/" });
    const discordUserId = code ? await opts.store.consumeLinkCode(code) : null;
    if (!discordUserId) return reply.code(410).send({ error: "That Discord link expired. Run /link again." });
    await opts.store.linkDiscord(discordUserId, req.githubId);
    return { linked: true, discordUserId };
  });

  /** Drops a waiting link without using it. */
  app.post("/auth/link/cancel", async (_req, reply) => {
    reply.clearCookie(LINK_COOKIE, { path: "/" });
    return reply.code(204).send();
  });

  /**
   * The tracker's sign-in comes back here, in the browser that started it (ADR 0012, D52). That browser holds the GitHub
   * session and the signed state cookie, so the account the tracker names is bound to this GitHub session, and only after
   * the person confirms. Every failure answers the same way: the sign-in expired, and nothing is bound.
   */
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/auth/tracker/callback", async (req, reply) => {
    const saved = readSignedJson(req, TRACKER_STATE_COOKIE, isTrackerSignInState);
    // The state is single-use, so its cookie goes whatever the answer.
    reply.clearCookie(TRACKER_STATE_COOKIE, { path: "/" });
    const expired = `${opts.webUrl}/?linked=tracker-expired`;
    const githubId = req.githubId;
    const { code, state, error } = req.query;
    const client = saved ? clients[saved.provider] : null;
    if (githubId === null || !opts.tracker || error || !saved || !client || typeof code !== "string" || code === "") {
      return reply.redirect(expired);
    }
    // The sign-in must return into the GitHub session that started it, so a return into another session is refused (R5-tstate).
    if (state !== saved.state || saved.githubId !== githubId) return reply.redirect(expired);

    let identity: OAuthIdentity;
    try {
      identity = await exchangeCodeForIdentity(saved.provider, client, trackerCallback, code, fetchFn);
    } catch (err) {
      // A refused or failed exchange says nothing about the person, so the sign-in is only expired.
      if (err instanceof TrackerError) return reply.redirect(expired);
      throw err;
    }
    reply.setCookie(
      TRACKER_PROOF_COOKIE,
      JSON.stringify({
        provider: identity.provider,
        externalAccountId: identity.externalAccountId,
        displayName: identity.displayName,
        githubId,
        expiresAt: Date.now() + TRACKER_SIGN_IN_MAX_AGE_S * 1000,
      }),
      { ...cookieBase, maxAge: TRACKER_SIGN_IN_MAX_AGE_S },
    );
    return reply.redirect(`${opts.webUrl}/?linked=confirm-tracker`);
  });

  /** The tracker account waiting to be linked in this browser, shown on the confirm prompt (ADR 0012, D52). */
  app.get("/auth/tracker/pending", async (req, reply) => {
    if (req.githubId === null) return reply.code(401).send({ error: "Sign in with GitHub" });
    const proof = proofFor(req);
    if (proof) return { provider: proof.provider, displayName: proof.displayName, kind: "identity" };
    // The bridge's code (the only one left, ADR 0012) is shown the same way, and only to the session that received it.
    const code = codeFor(req);
    const waiting = code !== null && opts.tracker ? await opts.tracker.peekLink(code) : null;
    if (waiting) return { provider: waiting.provider, displayName: waiting.displayName, kind: "code" };
    return reply.code(404).send({ error: NOTHING_WAITING });
  });

  /**
   * Links the waiting tracker account to the signed-in GitHub account (ADR 0003, ADR 0012). A proven sign-in is bound
   * first. Otherwise a one-time code (the bridge's) is consumed. Like /auth/link/confirm, it needs the session and a JSON
   * body, and the same-origin check in app.ts (which covers every POST) refuses cross-site requests.
   */
  app.post("/auth/tracker/confirm", async (req, reply) => {
    if (req.githubId === null) return reply.code(401).send({ error: "Sign in with GitHub" });
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
      return reply.code(415).send({ error: "Send the request as application/json" });
    }
    const githubId = req.githubId;
    const tracker = opts.tracker ?? null;
    const proof = proofFor(req);
    // The bridge code counts only for the session that received it (R3-cookie).
    const code = codeFor(req);
    // The proof and the bridge code are spent only by an answer that ends the sign-in: success, a 409, or an expired link (404
    // or 410). Any other failure keeps them, so Try again works (R5-proof-clear).
    const spend = () => {
      reply.clearCookie(TRACKER_PROOF_COOKIE, { path: "/" });
      reply.clearCookie(TRACKER_LINK_COOKIE, { path: "/" });
    };
    if (!tracker) {
      spend();
      return reply.code(404).send({ error: NOTHING_WAITING });
    }
    try {
      if (proof) {
        const linked = await tracker.linkWithIdentity(githubId, { provider: proof.provider, externalAccountId: proof.externalAccountId });
        // The account is linked, so a bridge code this session waits with is spent too (R3-cookie).
        if (code !== null) await tracker.cancelLink(code);
        spend();
        reply.clearCookie(TRACKER_STATE_COOKIE, { path: "/" });
        return { linked: true, provider: linked.provider, requeued: linked.requeued };
      }
      if (code !== null) {
        const linked = await tracker.confirmLink(githubId, code);
        spend();
        if (!linked) return reply.code(410).send({ error: "That tracker link expired. Create the ticket again." });
        return { linked: true, provider: linked.provider, requeued: linked.requeued };
      }
      spend();
      return reply.code(404).send({ error: NOTHING_WAITING });
    } catch (err) {
      // An account that another GitHub account holds is refused, and its owner must unlink it first (ADR 0012).
      if (err instanceof TrackerError && err.status === 409) {
        spend();
        return reply.code(409).send({ error: ALREADY_LINKED });
      }
      throw err;
    }
  });

  /**
   * Drops everything waiting for this browser: the bridge code is spent, so a forwarded comment link stops working, and
   * any proof or sign-in state is cleared (ADR 0012, D52).
   */
  app.post("/auth/tracker/cancel", async (req, reply) => {
    // Cancelling only spends the code, so it is not limited to the session that received it. Nothing is bound by it.
    const waiting = readTrackerLinkCookie(req);
    if (waiting !== null && opts.tracker) await opts.tracker.cancelLink(waiting.code);
    reply.clearCookie(TRACKER_LINK_COOKIE, { path: "/" });
    reply.clearCookie(TRACKER_PROOF_COOKIE, { path: "/" });
    reply.clearCookie(TRACKER_STATE_COOKIE, { path: "/" });
    return reply.code(204).send();
  });

  /**
   * Sends the browser to the tracker's sign-in, with a fresh state that the callback checks (ADR 0012, D52). The state also
   * holds the GitHub id of the session that started it, so a return into any other session is refused (R5-tstate).
   */
  function beginTrackerSignIn(reply: FastifyReply, provider: OAuthProvider, client: OAuthConfig, githubId: number) {
    const state = randomId(16);
    const entry: TrackerSignInState = { state, provider, githubId };
    reply.setCookie(TRACKER_STATE_COOKIE, JSON.stringify(entry), { ...cookieBase, maxAge: TRACKER_SIGN_IN_MAX_AGE_S });
    return reply.redirect(authorizeUrl(provider, client, trackerCallback, state));
  }

  app.post("/auth/logout", async (req, reply) => {
    // A cross-site HTML form always sends a form content type; the web app sends JSON (or nothing).
    const type = req.headers["content-type"];
    if (type !== undefined && !type.startsWith("application/json")) {
      return reply.code(415).send({ error: "Send the request as application/json" });
    }
    const sid = readSession(req);
    // Live streams of this person end with the session, and their rules and schedules stop acting as them
    // (DESIGN.md 5.9, rule 30). A failure disabling them is logged by its error name, and the sign-out still happens (R5-logout).
    if (req.githubId !== null) {
      opts.feed.closeUser(req.githubId);
      try {
        await disableCreatorWork(opts.store, req.githubId, SIGNED_OUT_REASON);
      } catch (err) {
        req.log.error({ err: err instanceof Error ? err.name : "Error" }, "sign-out: disabling the creator's work failed; signing out anyway");
      }
    }
    if (sid) await opts.store.deleteSession(sid);
    // Nothing a sign-in left in this browser outlives the session: every sign-in cookie goes (R3-cookie, R5-logout).
    for (const name of SIGN_IN_COOKIES) reply.clearCookie(name, { path: "/" });
    return reply.code(204).send();
  });
}

/** The tracker a tstart value names, with its sign-in client. Anything else, or a tracker with no client, is null. */
function signInFor(value: unknown, clients: TrackerSignInClients): { provider: OAuthProvider; client: OAuthConfig } | null {
  if (!isProvider(value)) return null;
  const client = clients[value];
  return client ? { provider: value, client } : null;
}

/** The tracker account a sign-in proved, when its cookie is intact, not expired, and bound to this GitHub session. */
function proofFor(req: FastifyRequest): TrackerProof | null {
  const proof = readSignedJson(req, TRACKER_PROOF_COOKIE, isTrackerProof);
  if (!proof || proof.expiresAt <= Date.now()) return null;
  return proof.githubId === req.githubId ? proof : null;
}

/** The bridge code in this browser's cookie, whichever session received it. Null when the cookie is absent or unreadable. */
function readTrackerLinkCookie(req: FastifyRequest): BoundCode | null {
  return readSignedJson(req, TRACKER_LINK_COOKIE, isBoundCode);
}

/** The bridge code waiting for this GitHub session. A code that another session received is not this session's (R3-cookie). */
function codeFor(req: FastifyRequest): string | null {
  return boundCodeFor(req, TRACKER_LINK_COOKIE);
}

/** The code in a signed cookie, when the GitHub session that received it is this one. Null for any other session (R5-linkcookie). */
function boundCodeFor(req: FastifyRequest, name: string): string | null {
  const entry = readSignedJson(req, name, isBoundCode);
  return entry !== null && entry.githubId === req.githubId ? entry.code : null;
}

interface TrackerSignInState {
  state: string;
  provider: OAuthProvider;
  /** The GitHub session that started the sign-in (R5-tstate). */
  githubId: number;
}

/** A one-time code and the GitHub id of the session that received it (R3-cookie, R5-linkcookie). */
interface BoundCode {
  code: string;
  githubId: number;
}

interface TrackerProof {
  provider: OAuthProvider;
  externalAccountId: string;
  displayName: string;
  githubId: number;
  expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProvider(value: unknown): value is OAuthProvider {
  return value === "jira" || value === "linear";
}

function isTrackerSignInState(value: unknown): value is TrackerSignInState {
  return isRecord(value) && typeof value.state === "string" && isProvider(value.provider) && typeof value.githubId === "number";
}

function isBoundCode(value: unknown): value is BoundCode {
  return isRecord(value) && typeof value.code === "string" && value.code !== "" && typeof value.githubId === "number";
}

function isTrackerProof(value: unknown): value is TrackerProof {
  return (
    isRecord(value) &&
    isProvider(value.provider) &&
    typeof value.externalAccountId === "string" &&
    value.externalAccountId !== "" &&
    typeof value.displayName === "string" &&
    typeof value.githubId === "number" &&
    typeof value.expiresAt === "number"
  );
}

function readSigned(req: FastifyRequest, name: string): string | null {
  const raw = req.cookies[name];
  if (!raw) return null;
  const u = req.unsignCookie(raw);
  return u.valid ? u.value : null;
}

/** A signed cookie that holds JSON, read only when it parses and passes the check. Anything else is null. */
function readSignedJson<T>(req: FastifyRequest, name: string, check: (value: unknown) => value is T): T | null {
  const raw = readSigned(req, name);
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return check(value) ? value : null;
  } catch {
    return null;
  }
}

function readSession(req: FastifyRequest): string | null {
  return readSigned(req, SESSION_COOKIE);
}

/** Resolve the session cookie to a GitHub user id on every request. */
export function sessionHook(store: Store) {
  return async (req: FastifyRequest) => {
    const sid = readSession(req);
    req.githubId = sid ? await store.getSessionUser(sid) : null;
  };
}

export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  if (req.githubId === null) return reply.code(401).send({ error: "Sign in with GitHub" });
}
