import { collectCalendarEvents, GitHubRequestError, GraphQLRequestError, renderCalendar } from "@open-project/core";
import { hashSecret, type CalendarFeedSources, type Store } from "@open-project/store";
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
  // The reads in progress, under the same key as the cache.
  const inFlight = new Map<string, Promise<string>>();

  // Only these routes use this handler. An error the route does not answer (a store or GitHub failure with no status
  // of its own) is logged and answered as a fixed 500: its message can name a connection string, so it never reaches the body.
  app.setErrorHandler((err, req, reply) => {
    // The log gets the error's name and code only: a database or client error message can carry a connection string or a token.
    const name = err instanceof Error ? err.name : "UnknownError";
    const code = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
    req.log.error({ errorName: name, errorCode: typeof code === "string" ? code : undefined }, "calendar feed failed");
    return reply.code(500).send({ error: "Internal error" });
  });

  /** Reads the feed as its owner and renders it. Throws what GitHub or the gateways throw. */
  async function renderFeed(githubId: number, label: string, sources: CalendarFeedSources): Promise<string> {
    const gateways = await opts.github.forUser(githubId);
    const { events } = await collectCalendarEvents(gateways, sources);
    return renderCalendar(`open.project: ${label}`, events, new Date());
  }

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
      // Requests for the same feed that miss the cache share one read: the first starts it, the rest await it. It is
      // removed when it settles, and only a success is cached, so a failure is retried by the next request.
      let read = inFlight.get(key);
      if (read === undefined) {
        // .then and .finally run after the entry is stored, so it is always removed after it is set.
        read = renderFeed(feed.githubId, feed.label, feed.sources)
          .then((rendered) => {
            cache.set(key, rendered);
            return rendered;
          })
          .finally(() => inFlight.delete(key));
        inFlight.set(key, read);
      }
      try {
        body = await read;
      } catch (err) {
        if (needsSignIn(err)) return reply.code(503).type(TEXT).send(SIGN_IN_AGAIN);
        if (err instanceof GitHubRequestError || err instanceof GraphQLRequestError) {
          return reply.code(502).type(TEXT).send(GITHUB_DOWN);
        }
        throw err;
      }
    }
    return reply
      .code(200)
      .header("content-type", "text/calendar; charset=utf-8")
      .header("cache-control", "private, max-age=900")
      .send(body);
  });
}
