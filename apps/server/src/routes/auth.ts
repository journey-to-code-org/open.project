import { randomId, type Store } from "@open-project/store";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { GitHubPort } from "../ports";

export const SESSION_COOKIE = "op_sid";
const STATE_COOKIE = "op_oauth";
const SESSION_TTL_MS = 30 * 24 * 3_600_000;

declare module "fastify" {
  interface FastifyRequest {
    githubId: number | null;
  }
}

export interface AuthOptions {
  store: Store;
  github: GitHubPort;
  webUrl: string;
  secureCookies: boolean;
}

/**
 * GitHub OAuth (user-to-server) sign-in, used both by the web app and by Discord's /link.
 * The resulting token is what every interface acts with, so GitHub stays the permission authority.
 */
export async function authRoutes(app: FastifyInstance, opts: AuthOptions) {
  const cookieBase = { path: "/", httpOnly: true, sameSite: "lax" as const, secure: opts.secureCookies, signed: true };

  app.get<{ Querystring: { link?: string } }>("/auth/github/login", async (req, reply) => {
    const state = randomId(16);
    reply.setCookie(STATE_COOKIE, JSON.stringify({ state, link: req.query.link ?? null }), { ...cookieBase, maxAge: 600 });
    return reply.redirect(opts.github.authorizeUrl(state));
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/auth/github/callback", async (req, reply) => {
    const raw = req.cookies[STATE_COOKIE];
    const unsigned = raw ? req.unsignCookie(raw) : null;
    reply.clearCookie(STATE_COOKIE, { path: "/" });
    let saved: { state: string; link: string | null } | null = null;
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
    let linked = false;
    if (saved.link) {
      const discordUserId = await opts.store.consumeLinkCode(saved.link);
      if (discordUserId) {
        await opts.store.linkDiscord(discordUserId, githubId);
        linked = true;
      }
    }
    const sid = await opts.store.createSession(githubId, SESSION_TTL_MS);
    reply.setCookie(SESSION_COOKIE, sid, { ...cookieBase, maxAge: SESSION_TTL_MS / 1000 });
    return reply.redirect(`${opts.webUrl}/${linked ? "?linked=discord" : saved.link ? "?linked=expired" : ""}`);
  });

  app.post("/auth/logout", async (req, reply) => {
    const sid = readSession(req);
    if (sid) await opts.store.deleteSession(sid);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });
}

function readSession(req: FastifyRequest): string | null {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return null;
  const u = req.unsignCookie(raw);
  return u.valid ? u.value : null;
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
