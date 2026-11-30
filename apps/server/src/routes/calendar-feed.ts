import { collectCalendarEvents, GitHubRequestError, GraphQLRequestError, renderCalendar } from "@open-project/core";
import { hashSecret, type Store } from "@open-project/store";
import type { FastifyInstance, FastifyReply } from "fastify";
import { TimedCache } from "../github";
import type { GitHubPort } from "../ports";
import { RateLimitedError } from "../ratelimit";
import { ReauthRequired } from "../tokens";

/**
 * The public calendar feed (the calendar contract, Server). GET /calendar/<token>.ics has no session: the token in the
 * path is the only credential, and it is a bearer secret. The server keeps only its SHA-256 hash. The events are read
 * as the person who created the feed (ADR 0003), so GitHub decides what appears.
 */

/** A feed's rendered calendar is reused this long. An edit changes updatedAt, so it shows at the next refresh. */
export const CALENDAR_CACHE_MS = 15 * 60_000;
/** The reply for a feed that is unknown, revoked, malformed, or not a .ics file. The same for all of them. */
const NOT_FOUND = "Not found";
const SIGN_IN_AGAIN = "Sign in to open.project again to refresh this calendar.";
const GITHUB_DOWN = "GitHub is unavailable";
const TEXT = "text/plain; charset=utf-8";
const ICS = ".ics";
/** A feed token is 32 random bytes in base64url, which is 43 characters. Any other value cannot be a token. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface CalendarFeedOptions {
  store: Store;
  github: GitHubPort;
}

/** A sign-in that has expired or a GitHub budget that is spent: the person must act, or must wait. */
function needsSignIn(err: unknown): boolean {
  if (err instanceof ReauthRequired || err instanceof RateLimitedError) return true;
  return err instanceof GitHubRequestError && err.status === 401;
}

function notFound(reply: FastifyReply) {
  return reply.code(404).type(TEXT).send(NOT_FOUND);
}

export async function calendarFeedRoutes(app: FastifyInstance, opts: CalendarFeedOptions) {
  // Per app, so a test's cache never outlives the test. Only a successful render is stored.
  const cache = new TimedCache<string>(CALENDAR_CACHE_MS);

  app.get<{ Params: { file: string } }>("/calendar/:file", async (req, reply) => {
    const { file } = req.params;
    if (!file.endsWith(ICS)) return notFound(reply);
    const token = file.slice(0, -ICS.length);
    if (!TOKEN.test(token)) return notFound(reply);
    // A revoked feed is not active, so calendarFeedForToken returns null and the cache is never consulted for it.
    const feed = await opts.store.calendarFeedForToken(hashSecret(token));
    if (!feed) return notFound(reply);

    const key = `${feed.id}:${feed.updatedAt}`;
    let body = cache.get(key);
    if (body === undefined) {
      try {
        const gateways = await opts.github.forUser(feed.githubId);
        const { events } = await collectCalendarEvents(gateways, feed.sources);
        body = renderCalendar(`open.project: ${feed.label}`, events, new Date());
      } catch (err) {
        if (needsSignIn(err)) return reply.code(503).type(TEXT).send(SIGN_IN_AGAIN);
        if (err instanceof GitHubRequestError || err instanceof GraphQLRequestError) {
          return reply.code(502).type(TEXT).send(GITHUB_DOWN);
        }
        throw err;
      }
      cache.set(key, body);
    }
    return reply
      .code(200)
      .header("content-type", "text/calendar; charset=utf-8")
      .header("cache-control", "private, max-age=900")
      .send(body);
  });
}
