import { NotFoundError, type ActingGateways } from "@open-project/core";
import { hashSecret, MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";

const USER = 7;
const OTHER = 8;
const FEED_URL = /^http:\/\/api\/calendar\/([A-Za-z0-9_-]{43})\.ics$/;
const VALID = { label: "Team calendar", repos: ["acme/widgets"], boards: ["acme/3"] };
const FEED_KEYS = ["boards", "createdAt", "id", "label", "repos", "updatedAt"];
const NO_TOKENS = { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null };

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** Gateways for the public feed route. The management tests only need them for the feed URL to answer. */
function emptyGateways(): ActingGateways {
  return {
    repos: { listMilestones: vi.fn(async () => []) },
    projects: {
      findProject: vi.fn(async () => {
        throw new NotFoundError("Project");
      }),
    },
  } as unknown as ActingGateways;
}

async function start() {
  const store = new MemoryStore();
  const forUser = vi.fn(async (_githubId: number) => emptyGateways());
  const app = await buildApp({
    store,
    github: createFakeGitHubPort({ forUser }),
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
    // The per-user limiter must not turn a test's requests into 429s.
    apiLimits: { mutationsPerMinute: 10_000, readsPerMinute: 10_000 },
  });
  // A feed row belongs to a user row, as in the database (the foreign key), so both people exist first.
  for (const githubId of [USER, OTHER]) {
    await store.upsertUser({ githubId, login: `person-${githubId}`, tokens: NO_TOKENS });
  }
  const cookies: Record<number, string> = {
    [USER]: `op_sid=${encodeURIComponent(app.signCookie(await store.createSession(USER, 60_000)))}`,
    [OTHER]: `op_sid=${encodeURIComponent(app.signCookie(await store.createSession(OTHER, 60_000)))}`,
  };

  /** A request as a signed-in person (or as nobody when `as` is null). Mutations send JSON, as the API requires. */
  function request(method: Method, url: string, options: { payload?: unknown; as?: number | null } = {}) {
    const as = options.as === undefined ? USER : options.as;
    const headers: Record<string, string> = {};
    if (as !== null) headers.cookie = cookies[as]!;
    if (method === "GET") return app.inject({ method, url, headers });
    headers["content-type"] = "application/json";
    return app.inject({ method, url, headers, payload: JSON.stringify(options.payload ?? {}) });
  }

  async function createFeed(body: unknown = VALID, as: number = USER) {
    const res = await request("POST", "/api/calendar/feeds", { payload: body, as });
    const json = res.json() as { feed: Record<string, unknown>; url: string };
    const token = FEED_URL.exec(json.url)?.[1] ?? "";
    return { res, feed: json.feed, url: json.url, token };
  }

  return { app, store, forUser, request, createFeed };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("calendar feed routes need a session", () => {
  it("answers 401 to each of the four routes without a session", async () => {
    const { app, request } = await start();
    const statuses = [
      (await request("GET", "/api/calendar/feeds", { as: null })).statusCode,
      (await request("POST", "/api/calendar/feeds", { as: null, payload: VALID })).statusCode,
      (await request("PUT", "/api/calendar/feeds/abc", { as: null, payload: VALID })).statusCode,
      (await request("DELETE", "/api/calendar/feeds/abc", { as: null })).statusCode,
    ];
    expect(statuses).toEqual([401, 401, 401, 401]);
    await app.close();
  });
});

describe("POST /api/calendar/feeds", () => {
  it("creates a feed and returns its URL with the token, and the feed view has no token", async () => {
    const { app, createFeed } = await start();
    const { res, feed, token } = await createFeed();
    expect(res.statusCode).toBe(201);
    expect(token).toHaveLength(43);
    expect(Object.keys(feed).sort()).toEqual(FEED_KEYS);
    expect(feed).toMatchObject({ label: "Team calendar", repos: ["acme/widgets"], boards: ["acme/3"] });
    expect(JSON.stringify(feed)).not.toContain(token);
    await app.close();
  });

  it("gives the store only the hash of the token, never the token", async () => {
    const { app, store, createFeed } = await start();
    const spy = vi.spyOn(store, "createCalendarFeed");
    const { token } = await createFeed();
    expect(spy).toHaveBeenCalledTimes(1);
    const [githubId, tokenHash] = spy.mock.calls[0]!;
    expect(githubId).toBe(USER);
    expect(tokenHash).toBe(hashSecret(token));
    expect(JSON.stringify(spy.mock.calls)).not.toContain(token);
    await app.close();
  });

  it("trims the label and the references, and removes duplicates (a repeat in another case too)", async () => {
    const { app, createFeed } = await start();
    const { res, feed } = await createFeed({
      label: "  Team calendar  ",
      repos: ["  acme/widgets ", "ACME/Widgets", "acme/gadgets"],
      boards: [" acme/3", "acme/3", "   "],
    });
    expect(res.statusCode).toBe(201);
    expect(feed).toMatchObject({ label: "Team calendar", repos: ["acme/widgets", "acme/gadgets"], boards: ["acme/3"] });
    await app.close();
  });

  it("refuses a label that is blank or longer than 80 characters, and accepts exactly 80", async () => {
    const { app, createFeed } = await start();
    for (const label of ["   ", "x".repeat(81)]) {
      const { res } = await createFeed({ ...VALID, label });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "The label must be 1 to 80 characters" });
    }
    expect((await createFeed({ ...VALID, label: "x".repeat(80) })).res.statusCode).toBe(201);
    await app.close();
  });

  it("refuses a label with a control character, since the label becomes the calendar's name", async () => {
    const { app, createFeed } = await start();
    const { res } = await createFeed({ ...VALID, label: "Team\ncalendar" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "The label must be plain text on one line" });
    await app.close();
  });

  it("refuses a repository reference that is not owner/name", async () => {
    const { app, createFeed } = await start();
    for (const repo of ["acme", "acme/widgets/extra", "acme/wid gets", "/widgets"]) {
      const { res } = await createFeed({ ...VALID, repos: [repo] });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "Repository references look like owner/name" });
    }
    await app.close();
  });

  it("refuses a board reference that is not owner/number", async () => {
    const { app, createFeed } = await start();
    for (const board of ["acme", "acme/0", "acme/1.5", "acme/-2"]) {
      const { res } = await createFeed({ ...VALID, boards: [board] });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "Board references look like owner/number" });
    }
    await app.close();
  });

  it("refuses a feed with no repository and no board", async () => {
    const { app, createFeed } = await start();
    for (const body of [{ label: "Empty", repos: [], boards: [] }, { label: "Blank", repos: ["  "], boards: [] }]) {
      const { res } = await createFeed(body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "Add at least one repository or board" });
    }
    await app.close();
  });

  it("refuses unknown keys and a missing field", async () => {
    const { app, request } = await start();
    const unknown = await request("POST", "/api/calendar/feeds", { payload: { ...VALID, extra: true } });
    expect(unknown.statusCode).toBe(400);
    const missing = await request("POST", "/api/calendar/feeds", { payload: { label: "No boards", repos: ["acme/widgets"] } });
    expect(missing.statusCode).toBe(400);
    await app.close();
  });

  it("allows at most 10 active feeds, and revoking one frees a place", async () => {
    const { app, request, createFeed } = await start();
    const made: string[] = [];
    for (let i = 0; i < 10; i++) {
      const { res, feed } = await createFeed({ ...VALID, repos: [`acme/repo-${i}`] });
      expect(res.statusCode).toBe(201);
      made.push(feed.id as string);
    }
    const eleventh = await createFeed({ ...VALID, repos: ["acme/repo-10"] });
    expect(eleventh.res.statusCode).toBe(400);
    expect(eleventh.res.json()).toEqual({ error: "You can have at most 10 calendar feeds" });

    expect((await request("DELETE", `/api/calendar/feeds/${made[0]}`)).statusCode).toBe(204);
    expect((await createFeed({ ...VALID, repos: ["acme/repo-10"] })).res.statusCode).toBe(201);
    await app.close();
  });
});

describe("GET /api/calendar/feeds", () => {
  it("lists the caller's active feeds with no token and no hash", async () => {
    const { app, request, createFeed } = await start();
    const { token } = await createFeed();
    const res = await request("GET", "/api/calendar/feeds");
    expect(res.statusCode).toBe(200);
    const body = res.json() as { feeds: Record<string, unknown>[] };
    expect(body.feeds).toHaveLength(1);
    expect(Object.keys(body.feeds[0]!).sort()).toEqual(FEED_KEYS);
    expect(res.body).not.toContain(token);
    expect(res.body).not.toContain(hashSecret(token));
    expect(res.body).not.toContain('"token"');
    await app.close();
  });

  it("lists only the caller's own feeds", async () => {
    const { app, request, createFeed } = await start();
    await createFeed();
    await createFeed(VALID, OTHER);
    const body = (await request("GET", "/api/calendar/feeds")).json() as { feeds: unknown[] };
    expect(body.feeds).toHaveLength(1);
    await app.close();
  });
});

describe("PUT /api/calendar/feeds/:id", () => {
  it("edits the label and sources, keeps the feed URL, and the URL still answers", async () => {
    const { app, request, createFeed } = await start();
    const created = await createFeed();
    // updatedAt has millisecond resolution; wait so the edit is visibly later.
    await sleep(5);
    const res = await request("PUT", `/api/calendar/feeds/${created.feed.id as string}`, {
      payload: { label: "Renamed", repos: ["acme/gadgets"], boards: [] },
    });
    expect(res.statusCode).toBe(200);
    const { feed } = res.json() as { feed: Record<string, unknown> };
    expect(Object.keys(feed).sort()).toEqual(FEED_KEYS);
    expect(feed).toMatchObject({ label: "Renamed", repos: ["acme/gadgets"], boards: [] });
    expect(feed.updatedAt).not.toBe(created.feed.updatedAt);

    const answer = await app.inject({ url: `/calendar/${created.token}.ics` });
    expect(answer.statusCode).toBe(200);
    expect(answer.body).toContain("Renamed");
    await app.close();
  });

  it("applies the same checks as POST", async () => {
    const { app, request, createFeed } = await start();
    const { feed } = await createFeed();
    const url = `/api/calendar/feeds/${feed.id as string}`;
    const badRepo = await request("PUT", url, { payload: { label: "X", repos: ["acme"], boards: [] } });
    expect(badRepo.statusCode).toBe(400);
    expect(badRepo.json()).toEqual({ error: "Repository references look like owner/name" });
    const empty = await request("PUT", url, { payload: { label: "X", repos: [], boards: [] } });
    expect(empty.json()).toEqual({ error: "Add at least one repository or board" });
    await app.close();
  });

  it("answers 404 for another person's feed and for an unknown id, and changes nothing", async () => {
    const { app, request, createFeed } = await start();
    const { feed } = await createFeed();
    const byOther = await request("PUT", `/api/calendar/feeds/${feed.id as string}`, { as: OTHER, payload: { ...VALID, label: "Stolen" } });
    expect(byOther.statusCode).toBe(404);
    const unknown = await request("PUT", "/api/calendar/feeds/nope", { payload: VALID });
    expect(unknown.statusCode).toBe(404);
    const list = (await request("GET", "/api/calendar/feeds")).json() as { feeds: { label: string }[] };
    expect(list.feeds.map((f) => f.label)).toEqual(["Team calendar"]);
    await app.close();
  });
});

describe("DELETE /api/calendar/feeds/:id", () => {
  it("revokes the feed: 204, its URL answers 404, and it leaves the list", async () => {
    const { app, request, createFeed } = await start();
    const { feed, token } = await createFeed();
    const url = `/api/calendar/feeds/${feed.id as string}`;
    expect((await request("DELETE", url)).statusCode).toBe(204);

    const answer = await app.inject({ url: `/calendar/${token}.ics` });
    expect(answer.statusCode).toBe(404);
    expect(answer.body).toBe("Not found");

    const list = (await request("GET", "/api/calendar/feeds")).json() as { feeds: unknown[] };
    expect(list.feeds).toEqual([]);
    expect((await request("DELETE", url)).statusCode).toBe(404);
    await app.close();
  });

  it("answers 404 for another person's feed, which stays active, and for an unknown id", async () => {
    const { app, request, createFeed } = await start();
    const { feed, token } = await createFeed();
    expect((await request("DELETE", `/api/calendar/feeds/${feed.id as string}`, { as: OTHER })).statusCode).toBe(404);
    expect((await request("DELETE", "/api/calendar/feeds/nope")).statusCode).toBe(404);
    const answer = await app.inject({ url: `/calendar/${token}.ics` });
    expect(answer.statusCode).toBe(200);
    await app.close();
  });
});
