import { InvalidInputError, NotFoundError, parseBoardRef, parseRepoRef } from "@open-project/core";
import { CalendarFeedLimitError, hashSecret, type CalendarFeedInfo, type CalendarFeedSources } from "@open-project/store";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ApiOptions } from "./shared";

/**
 * Calendar feed management (ADR 0003 and the calendar contract). A person creates, edits, lists and revokes the
 * iCalendar feeds that the public route /calendar/:file serves. The feed token is shown once, in the URL returned by
 * POST, and only its SHA-256 hash is stored (hashSecret). These routes never read GitHub: they only record which
 * repositories and boards a feed names.
 */

/** The most feeds one person may have active at once. */
export const MAX_ACTIVE_FEEDS = 10;
/** The most repository references, and the most board references, one feed may name. */
const MAX_REFERENCES = 20;
const LABEL_MAX = 80;

/** A feed as the web app sees it. Never the token and never its hash. */
export interface CalendarFeedView {
  id: string;
  label: string;
  repos: string[];
  boards: string[];
  createdAt: string;
  updatedAt: string;
}

/** The feed URL is absolute, so the public URL of the server is needed (app.ts passes it through the API options). */
export interface CalendarRouteOptions extends ApiOptions {
  publicUrl: string;
}

interface FeedBody {
  label: string;
  repos: string[];
  boards: string[];
}

/**
 * Fastify strips unknown keys (removeAdditional), so additionalProperties alone would not refuse one. propertyNames is
 * checked first, so an unknown key is refused here (the same pattern as the intake submit body).
 */
const feedBody = {
  type: "object",
  additionalProperties: false,
  propertyNames: { enum: ["label", "repos", "boards"] },
  required: ["label", "repos", "boards"],
  properties: {
    // parseFeedInput checks the label after trimming, so the schema only checks the type.
    label: { type: "string" },
    repos: { type: "array", maxItems: MAX_REFERENCES, items: { type: "string" } },
    boards: { type: "array", maxItems: MAX_REFERENCES, items: { type: "string" } },
  },
} as const;

const feedParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", minLength: 1, maxLength: 200 } },
} as const;

export function toCalendarFeedView(feed: CalendarFeedInfo): CalendarFeedView {
  return {
    id: feed.id,
    label: feed.label,
    repos: [...feed.sources.repos],
    boards: [...feed.sources.boards],
    createdAt: feed.createdAt,
    updatedAt: feed.updatedAt,
  };
}

/**
 * Trims each reference, drops blank ones, and removes repeats. GitHub names are case-insensitive, so "Acme/Widgets" and
 * "acme/widgets" are the same reference: the first spelling given is kept. The order given is kept.
 */
function distinctReferences(refs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of refs) {
    const ref = raw.trim();
    if (ref === "") continue;
    const key = ref.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

/** Checks a POST or PUT body. Throws InvalidInputError with the message the client shows (mapped to 400). */
function parseFeedInput(body: FeedBody): { label: string; sources: CalendarFeedSources } {
  const label = body.label.trim();
  if (label.length < 1 || [...label].length > LABEL_MAX) {
    throw new InvalidInputError(`The label must be 1 to ${LABEL_MAX} characters`);
  }
  // The label becomes the calendar's name and the text a calendar app shows, so it is one line of printable text.
  if (/[\u0000-\u001f\u007f]/.test(label)) {
    throw new InvalidInputError("The label must be plain text on one line");
  }
  const repos = distinctReferences(body.repos);
  const boards = distinctReferences(body.boards);
  if (repos.length + boards.length === 0) throw new InvalidInputError("Add at least one repository or board");
  for (const ref of repos) {
    try {
      parseRepoRef(ref);
    } catch {
      throw new InvalidInputError("Repository references look like owner/name");
    }
  }
  for (const ref of boards) {
    try {
      parseBoardRef(ref);
    } catch {
      throw new InvalidInputError("Board references look like owner/number");
    }
  }
  return { label, sources: { repos, boards } };
}

export async function calendarRoutes(app: FastifyInstance, opts: CalendarRouteOptions) {
  const store = opts.store;
  const publicUrl = opts.publicUrl.replace(/\/+$/, "");

  app.get("/api/calendar/feeds", async (req) => {
    const feeds = await store.listCalendarFeeds(req.githubId!);
    return { feeds: feeds.map(toCalendarFeedView) };
  });

  app.post<{ Body: FeedBody }>("/api/calendar/feeds", { schema: { body: feedBody } }, async (req, reply) => {
    const githubId = req.githubId!;
    const input = parseFeedInput(req.body);
    // The token is shown once, in this response. The store receives only its hash. The store counts and inserts in one
    // step, so two creates at once cannot pass the limit together.
    const token = randomBytes(32).toString("base64url");
    let feed;
    try {
      feed = await store.createCalendarFeed(githubId, hashSecret(token), input.label, input.sources, { maxActive: MAX_ACTIVE_FEEDS });
    } catch (err) {
      if (err instanceof CalendarFeedLimitError) throw new InvalidInputError(err.message);
      throw err;
    }
    return reply.code(201).send({ feed: toCalendarFeedView(feed), url: `${publicUrl}/calendar/${token}.ics` });
  });

  app.put<{ Params: { id: string }; Body: FeedBody }>(
    "/api/calendar/feeds/:id",
    { schema: { params: feedParams, body: feedBody } },
    async (req) => {
      const input = parseFeedInput(req.body);
      // The URL does not change: updateCalendarFeed keeps the token and its hash.
      const feed = await store.updateCalendarFeed(req.githubId!, req.params.id, { label: input.label, sources: input.sources });
      if (!feed) throw new NotFoundError("Calendar feed");
      return { feed: toCalendarFeedView(feed) };
    },
  );

  app.delete<{ Params: { id: string } }>("/api/calendar/feeds/:id", { schema: { params: feedParams } }, async (req, reply) => {
    const revoked = await store.revokeCalendarFeed(req.githubId!, req.params.id);
    if (!revoked) throw new NotFoundError("Calendar feed");
    return reply.code(204).send();
  });
}
