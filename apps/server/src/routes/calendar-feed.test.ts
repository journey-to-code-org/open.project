import { GitHubRequestError, type ActingGateways } from "@open-project/core";
import { hashSecret, MemoryStore, type CalendarFeedSources, type Store } from "@open-project/store";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../app";
import { LiveFeed } from "../live-feed";
import { loggerOptions } from "../logging";
import { RateLimitedError } from "../ratelimit";
import { createFakeGitHubPort } from "../testing/fake-github";
import { calendarFeedRoutes } from "./calendar-feed";

const USER = 7;
const SIGN_IN = "Sign in to open.project again to refresh this calendar.";
const MILESTONE = {
  id: "MS_1",
  number: 2,
  title: "Beta",
  state: "OPEN" as const,
  dueOn: "2026-12-15T00:00:00Z",
  description: null,
  openIssues: 3,
  closedIssues: 1,
};
const SOURCES: CalendarFeedSources = { repos: ["acme/widgets"], boards: ["acme/3"] };

interface FakeOptions {
  listMilestones?: ReturnType<typeof vi.fn>;
}

/**
 * Fake gateways for collectCalendarEvents: one open milestone with a due date in acme/widgets, and the board acme/3 whose
 * ITERATION field lists one 14-day iteration.
 */
function fakeGateways(options: FakeOptions = {}) {
  const listMilestones = options.listMilestones ?? vi.fn(async () => [MILESTONE]);
  const gateways = {
    repos: { listMilestones },
    projects: {
      findProject: vi.fn(async (owner: string, number: number) => ({
        id: "PVT_1",
        number,
        title: "Roadmap",
        url: `https://github.com/orgs/${owner}/projects/${number}`,
        closed: false,
        owner,
      })),
      getProjectFields: vi.fn(async () => [
        {
          id: "F_1",
          name: "Iteration",
          dataType: "ITERATION",
          iterations: [{ id: "IT_1", title: "Sprint 1", startDate: "2026-12-01", duration: 14 }],
        },
      ]),
    },
  };
  return { gateways, listMilestones };
}

async function start(options: FakeOptions = {}) {
  const store = new MemoryStore();
  const { gateways, listMilestones } = fakeGateways(options);
  const forUser = vi.fn(async (_githubId: number) => gateways as unknown as ActingGateways);
  const app = await buildApp({
    store,
    github: createFakeGitHubPort({ forUser }),
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
  });
  return { app, store, forUser, listMilestones };
}

/** An active feed for USER, created through the store, with its token (the token is never stored). */
async function makeFeed(store: MemoryStore, label = "Mine", sources: CalendarFeedSources = SOURCES) {
  await store.upsertUser({ githubId: USER, login: "person-7", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  const token = randomBytes(32).toString("base64url");
  const feed = await store.createCalendarFeed(USER, hashSecret(token), label, sources);
  return { token, feed };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("GET /calendar/:file", () => {
  it("answers 404 with the same body for a path without .ics, an unknown, a malformed, or a revoked token", async () => {
    const { app, store, forUser } = await start();
    const { token, feed } = await makeFeed(store);
    const unknown = randomBytes(32).toString("base64url");
    const asks = [`/calendar/${token}`, `/calendar/${unknown}.ics`, "/calendar/not-a-token.ics", `/calendar/${token}.ICS`];
    for (const url of asks) {
      const res = await app.inject({ url });
      expect([url, res.statusCode, res.body]).toEqual([url, 404, "Not found"]);
    }
    expect(forUser).not.toHaveBeenCalled();

    expect(await store.revokeCalendarFeed(USER, feed.id)).toBe(true);
    const revoked = await app.inject({ url: `/calendar/${token}.ics` });
    expect([revoked.statusCode, revoked.body]).toEqual([404, "Not found"]);
    expect(forUser).not.toHaveBeenCalled();
    await app.close();
  });

  it("answers the feed as text/calendar with the milestone and iteration events and the calendar name", async () => {
    const { app, store, forUser, listMilestones } = await start();
    const { token } = await makeFeed(store, "Mine");
    const res = await app.inject({ url: `/calendar/${token}.ics` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/calendar; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("private, max-age=900");
    expect(res.body.startsWith("BEGIN:VCALENDAR")).toBe(true);
    expect(res.body).toContain("X-WR-CALNAME:open.project: Mine");
    expect(res.body).toContain("UID:milestone-MS_1@open-project");
    expect(res.body).toContain("SUMMARY:Milestone: Beta (acme/widgets)");
    expect(res.body).toContain("UID:iteration-IT_1@open-project");
    expect(res.body).toContain("SUMMARY:Iteration: Sprint 1 (Roadmap)");
    expect(forUser).toHaveBeenCalledWith(USER);
    expect(listMilestones).toHaveBeenCalledWith("acme", "widgets", "OPEN", 500);
    await app.close();
  });

  it("reuses a rendered feed for 15 minutes, and reads GitHub again after an edit", async () => {
    const { app, store, forUser } = await start();
    const { token, feed } = await makeFeed(store, "Mine");
    const url = `/calendar/${token}.ics`;
    await app.inject({ url });
    await app.inject({ url });
    expect(forUser).toHaveBeenCalledTimes(1);

    // updatedAt has millisecond resolution; wait so the edit gets a new cache key.
    await sleep(5);
    await store.updateCalendarFeed(USER, feed.id, { label: "Renamed", sources: SOURCES });
    const after = await app.inject({ url });
    expect(forUser).toHaveBeenCalledTimes(2);
    expect(after.body).toContain("X-WR-CALNAME:open.project: Renamed");
    await app.close();
  });

  it("shares one read between 25 concurrent requests for a feed that is not cached, and answers each with the same 200", async () => {
    const listMilestones = vi.fn(async () => {
      await sleep(20);
      return [MILESTONE];
    });
    const { app, store, forUser } = await start({ listMilestones });
    const { token } = await makeFeed(store);
    const url = `/calendar/${token}.ics`;

    const replies = await Promise.all(Array.from({ length: 25 }, () => app.inject({ url })));
    await app.close();

    expect(forUser).toHaveBeenCalledTimes(1);
    expect(listMilestones).toHaveBeenCalledTimes(1);
    expect(replies.map((res) => res.statusCode)).toEqual(Array.from({ length: 25 }, () => 200));
    expect(new Set(replies.map((res) => res.body)).size).toBe(1);
    expect(replies[0]?.body).toContain("UID:milestone-MS_1@open-project");
  });

  it("answers 503 with the sign-in text when GitHub refuses the person's sign-in, and does not cache it", async () => {
    const listMilestones = vi.fn().mockRejectedValueOnce(new GitHubRequestError(401, "Bad credentials")).mockResolvedValue([MILESTONE]);
    const { app, store, forUser } = await start({ listMilestones });
    const { token } = await makeFeed(store);
    const url = `/calendar/${token}.ics`;

    const refused = await app.inject({ url });
    expect([refused.statusCode, refused.body]).toEqual([503, SIGN_IN]);

    const retry = await app.inject({ url });
    expect(retry.statusCode).toBe(200);
    expect(forUser).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it("answers 503 with the sign-in text when the person's GitHub budget is spent, and does not cache it", async () => {
    const { app, store, forUser } = await start();
    forUser.mockRejectedValueOnce(new RateLimitedError(60));
    const { token } = await makeFeed(store);
    const url = `/calendar/${token}.ics`;

    const refused = await app.inject({ url });
    expect([refused.statusCode, refused.body]).toEqual([503, SIGN_IN]);

    const retry = await app.inject({ url });
    expect(retry.statusCode).toBe(200);
    await app.close();
  });

  it("answers 502 when GitHub fails, and does not cache it", async () => {
    const listMilestones = vi.fn().mockRejectedValueOnce(new GitHubRequestError(502, "Bad Gateway")).mockResolvedValue([MILESTONE]);
    const { app, store } = await start({ listMilestones });
    const { token } = await makeFeed(store);
    const url = `/calendar/${token}.ics`;
    const failed = await app.inject({ url });
    expect([failed.statusCode, failed.body]).toEqual([502, "GitHub is unavailable"]);
    expect((await app.inject({ url })).statusCode).toBe(200);
    await app.close();
  });

  it("answers 500 with a fixed body, and logs the error, when the store throws a message that names a connection string", async () => {
    const CONNECTION = "postgres://feed:FAKE-DB-PASSWORD-123@db.internal:5432/open";
    const brokenStore = {
      calendarFeedForToken: vi.fn(async () => {
        throw new Error(`connect failed for ${CONNECTION}`);
      }),
    } as unknown as Store;
    const lines: string[] = [];
    const stream = { write: (line: string) => void lines.push(line) };
    const app = Fastify({ logger: { level: "info", stream, ...loggerOptions() } });
    await app.register(calendarFeedRoutes, { store: brokenStore, github: createFakeGitHubPort({ forUser: vi.fn() }) });

    const res = await app.inject({ url: `/calendar/${randomBytes(32).toString("base64url")}.ics` });
    await app.close();

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: "Internal error" });
    expect(res.body).not.toContain("FAKE-DB-PASSWORD-123");
    expect(res.body).not.toContain(CONNECTION);
    expect(lines.join("")).toContain("calendar feed failed");
  });

  it("answers 500 with the same fixed body when GitHub fails with an error that is not a GitHub status", async () => {
    const CONNECTION = "postgres://feed:FAKE-DB-PASSWORD-456@db.internal:5432/open";
    const store = new MemoryStore();
    const forUser = vi.fn(async () => {
      throw new Error(`unexpected ${CONNECTION}`);
    });
    const app = Fastify({ logger: { level: "error", stream: { write: () => undefined } } });
    await app.register(calendarFeedRoutes, { store, github: createFakeGitHubPort({ forUser }) });
    const { token } = await makeFeed(store);

    const res = await app.inject({ url: `/calendar/${token}.ics` });
    await app.close();

    expect([res.statusCode, JSON.parse(res.body)]).toEqual([500, { error: "Internal error" }]);
    expect(res.body).not.toContain("FAKE-DB-PASSWORD-456");
  });

  it("never writes the feed token to the request log", async () => {
    const store = new MemoryStore();
    const { gateways } = fakeGateways();
    const forUser = vi.fn(async (_githubId: number) => gateways as unknown as ActingGateways);
    const lines: string[] = [];
    const stream = { write: (line: string) => void lines.push(line) };
    const app = Fastify({ logger: { level: "info", stream, ...loggerOptions() } });
    await app.register(calendarFeedRoutes, { store, github: createFakeGitHubPort({ forUser }) });

    const { token, feed } = await makeFeed(store);
    const answered = await app.inject({ url: `/calendar/${token}.ics` });
    await store.revokeCalendarFeed(USER, feed.id);
    const gone = await app.inject({ url: `/calendar/${token}.ics` });
    await app.close();

    expect([answered.statusCode, gone.statusCode]).toEqual([200, 404]);
    const text = lines.join("");
    expect(text).toContain("/calendar/[redacted]");
    expect(text).not.toContain(token);
  });
});
