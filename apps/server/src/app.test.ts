import { GitHubRequestError, NotFoundError, type ActingGateways, type ProjectGateway } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { signGitHubPayload, type JobEventProcessor } from "@open-project/sync";
import type { TrackerRuntime } from "@open-project/tracker";
import { describe, expect, it, vi } from "vitest";
import { buildApp, isGuardedMutation } from "./app";
import { LiveFeed, type FeedAccess } from "./live-feed";
import { createFakeGitHubPort } from "./testing/fake-github";
import { ReauthRequired } from "./tokens";

const SECRET = "whsec";

const allowAll: FeedAccess = {
  viewerCanRead: async () => true,
  contentReadable: async () => true,
  projectReadable: async () => true,
};

async function setup() {
  const store = new MemoryStore();
  const feed = new LiveFeed({ access: allowAll });
  const process = vi.fn(async () => "queued" as const);
  const processor = { process } as unknown as JobEventProcessor;
  const gateway = {
    listProjects: vi.fn(async () => [{ id: "P1", number: 1, title: "Roadmap", url: "u", closed: false }]),
    createDraft: vi.fn(async (_p: string, title: string) => ({ id: "I1", status: null, content: { type: "DRAFT_ISSUE", id: "D", title, body: "" } })),
    getProjectOwner: vi.fn(async () => "o"),
    // Draft writes re-read ProjectV2.public (D48). This project is private.
    isPublic: vi.fn(async () => false),
    // :itemId routes check the item belongs to the path's project (assertItemInProject, DESIGN.md 5.0).
    getItem: vi.fn(async (itemId: string) => ({ id: itemId, project: { id: "P1" } })),
    setFieldValue: vi.fn(async () => {}),
    assignToMe: vi.fn(async () => {}),
  } as unknown as ProjectGateway;
  const acting = { projects: gateway } as unknown as ActingGateways;
  const github = createFakeGitHubPort({
    completeLogin: vi.fn(async () => {
      await store.upsertUser({ githubId: 7, login: "mikey", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
      return { githubId: 7, login: "mikey" };
    }),
    forUser: vi.fn(async () => acting),
    installationIdForOwner: vi.fn(async () => 42),
    projectReadable: vi.fn(async () => true),
  });
  const app = await buildApp({
    store,
    github,
    processor,
    feed,
    sessionSecret: "x".repeat(32),
    webhookSecret: SECRET,
    webUrl: "http://web",
    publicUrl: "http://api",
  });

  /** Walk the real OAuth redirect dance and return the session cookie. */
  async function signIn(link?: string) {
    const login = await app.inject({ url: `/auth/github/login${link ? `?link=${link}` : ""}` });
    const state = new URL(login.headers.location as string).searchParams.get("state");
    const stateCookie = login.cookies.find((c) => c.name === "op_oauth")!;
    const cb = await app.inject({
      url: `/auth/github/callback?code=abc&state=${state}`,
      cookies: { op_oauth: stateCookie.value },
    });
    const sid = cb.cookies.find((c) => c.name === "op_sid");
    return { cb, sid: sid?.value };
  }

  return { app, store, feed, process, gateway, github, signIn };
}

describe("webhooks", () => {
  const body = JSON.stringify({
    action: "created",
    projects_v2_item: { node_id: "PVTI", project_node_id: "P1", content_node_id: "D" },
    organization: { login: "o" },
    installation: { id: 42 },
  });
  const headers = (sig: string, delivery = "d-1") => ({
    "content-type": "application/json",
    "x-github-event": "projects_v2_item",
    "x-github-delivery": delivery,
    "x-hub-signature-256": sig,
  });

  it("rejects bad signatures before anything is recorded", async () => {
    const { app, process } = await setup();
    const r = await app.inject({ method: "POST", url: "/webhooks/github", payload: body, headers: headers("sha256=nope") });
    expect(r.statusCode).toBe(401);
    expect(process).not.toHaveBeenCalled();
  });

  it("answers 202 with result queued after the outbox write, passing the raw event through", async () => {
    const { app, process } = await setup();
    const r = await app.inject({
      method: "POST",
      url: "/webhooks/github",
      payload: body,
      headers: headers(signGitHubPayload(SECRET, body)),
    });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ result: "queued" });
    expect(process).toHaveBeenCalledWith("projects_v2_item", "d-1", JSON.parse(body));
  });

  it("answers 400 for missing delivery headers and for invalid JSON with a valid signature", async () => {
    const { app, process } = await setup();
    const missing = await app.inject({
      method: "POST",
      url: "/webhooks/github",
      payload: body,
      headers: { "content-type": "application/json", "x-hub-signature-256": signGitHubPayload(SECRET, body) },
    });
    expect(missing.statusCode).toBe(400);

    const broken = "{not json";
    const invalid = await app.inject({
      method: "POST",
      url: "/webhooks/github",
      payload: broken,
      headers: headers(signGitHubPayload(SECRET, broken), "d-2"),
    });
    expect(invalid.statusCode).toBe(400);
    expect(process).not.toHaveBeenCalled();
  });
});

describe("auth + api", () => {
  it("requires sign-in for the API", async () => {
    const { app } = await setup();
    expect((await app.inject({ url: "/api/me" })).statusCode).toBe(401);
  });

  it("rejects callbacks with a forged state", async () => {
    const { app } = await setup();
    const r = await app.inject({ url: "/auth/github/callback?code=abc&state=forged" });
    expect(r.statusCode).toBe(400);
  });

  it("signs in through OAuth and acts as the user", async () => {
    const { app, signIn, gateway, github } = await setup();
    const { cb, sid } = await signIn();
    expect(cb.headers.location).toBe("http://web/");
    expect(sid).toBeTruthy();

    const me = await app.inject({ url: "/api/me", cookies: { op_sid: sid! } });
    expect(me.json()).toEqual({ githubId: 7, login: "mikey" });

    const projects = await app.inject({ url: "/api/owners/o/projects", cookies: { op_sid: sid! } });
    expect(projects.json()).toMatchObject({ installed: true, projects: [{ title: "Roadmap" }] });

    const created = await app.inject({
      method: "POST",
      url: "/api/projects/P1/drafts",
      cookies: { op_sid: sid! },
      payload: { title: "From the web" },
    });
    expect(created.statusCode).toBe(201);
    expect(gateway.createDraft).toHaveBeenCalledWith("P1", "From the web", "");
    expect(github.forUser).toHaveBeenCalledWith(7);
  });

  it("validates bodies and refuses mutations that are not application/json", async () => {
    const { app, signIn } = await setup();
    const { sid } = await signIn();
    const empty = await app.inject({ method: "POST", url: "/api/projects/P1/drafts", cookies: { op_sid: sid! }, payload: { title: "" } });
    expect(empty.statusCode).toBe(400);
    const form = await app.inject({
      method: "POST",
      url: "/api/projects/P1/drafts",
      cookies: { op_sid: sid! },
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "title=csrf",
    });
    expect(form.statusCode).toBe(415);
    const bodyless = await app.inject({ method: "POST", url: "/api/projects/P1/items/I1/assign-me", cookies: { op_sid: sid! } });
    expect(bodyless.statusCode).toBe(415);
  });

  it("refuses cross-site mutations by Origin and by Sec-Fetch-Site", async () => {
    const { app, signIn, gateway } = await setup();
    const { sid } = await signIn();
    const json = { "content-type": "application/json" };
    const evil = await app.inject({
      method: "POST",
      url: "/api/projects/P1/drafts",
      cookies: { op_sid: sid! },
      headers: { ...json, origin: "https://evil.example" },
      payload: { title: "x" },
    });
    expect(evil.statusCode).toBe(403);
    const crossSite = await app.inject({
      method: "POST",
      url: "/api/projects/P1/drafts",
      cookies: { op_sid: sid! },
      headers: { ...json, "sec-fetch-site": "cross-site" },
      payload: { title: "x" },
    });
    expect(crossSite.statusCode).toBe(403);
    const ours = await app.inject({
      method: "POST",
      url: "/api/projects/P1/drafts",
      cookies: { op_sid: sid! },
      headers: { ...json, origin: "http://web" },
      payload: { title: "x" },
    });
    expect(ours.statusCode).toBe(201);
    expect(gateway.createDraft).toHaveBeenCalledTimes(1);
  });

  it("edits custom fields and assigns the user, refusing malformed values", async () => {
    const { app, signIn, gateway } = await setup();
    const { sid } = await signIn();
    const cookies = { op_sid: sid! };
    const json = { "content-type": "application/json" };

    const set = await app.inject({ method: "PUT", url: "/api/projects/P1/items/I1/fields/F1", cookies, headers: json, payload: { value: { number: 3 } } });
    expect(set.statusCode).toBe(204);
    expect(gateway.setFieldValue).toHaveBeenCalledWith("P1", "I1", "F1", { number: 3 });

    for (const value of [{}, { text: "a", number: 1 }, { date: "next tuesday" }, { bogus: 1 }]) {
      const bad = await app.inject({ method: "PUT", url: "/api/projects/P1/items/I1/fields/F1", cookies, headers: json, payload: { value } });
      expect(bad.statusCode).toBe(400);
    }
    expect(gateway.setFieldValue).toHaveBeenCalledTimes(1);

    const assign = await app.inject({ method: "POST", url: "/api/projects/P1/items/I1/assign-me", cookies, headers: json, payload: {} });
    expect(assign.statusCode).toBe(204);
    expect(gateway.assignToMe).toHaveBeenCalledWith("I1");
  });

  it("maps GitHub, reauth and unexpected failures without leaking details", async () => {
    const { app, signIn, gateway } = await setup();
    const { sid } = await signIn();
    const cookies = { op_sid: sid! };
    const json = { "content-type": "application/json" };
    const post = () => app.inject({ method: "POST", url: "/api/projects/P1/drafts", cookies, headers: json, payload: { title: "x" } });

    vi.mocked(gateway.createDraft).mockRejectedValueOnce(new GitHubRequestError(404, "Resource not accessible at https://api.github.com/x"));
    const notFound = await post();
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json().error).not.toContain("https://");

    vi.mocked(gateway.createDraft).mockRejectedValueOnce(new ReauthRequired(7));
    const reauth = await post();
    expect(reauth.statusCode).toBe(401);
    expect(reauth.json()).toMatchObject({ reauth: true });

    vi.mocked(gateway.createDraft).mockRejectedValueOnce(new Error("db password is hunter2"));
    const boom = await post();
    expect(boom.statusCode).toBe(500);
    expect(boom.json()).toEqual({ error: "Internal error" });

    vi.mocked(gateway.createDraft).mockRejectedValueOnce(new NotFoundError("Project"));
    expect((await post()).statusCode).toBe(404);
  });

  it("answers 400 for an events request with neither or both scopes, and 404 for an unreadable project", async () => {
    const { app, signIn, github } = await setup();
    const { sid } = await signIn();
    const cookies = { op_sid: sid! };
    expect((await app.inject({ url: "/api/events", cookies })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/events?projectId=P1&repo=o/r", cookies })).statusCode).toBe(400);
    vi.mocked(github.projectReadable).mockResolvedValueOnce(false);
    expect((await app.inject({ url: "/api/events?projectId=P1", cookies })).statusCode).toBe(404);
  });

  it("closes a person's live streams at logout", async () => {
    const { app, signIn, feed } = await setup();
    const { sid } = await signIn();
    const end = vi.fn();
    feed.subscribe({ githubId: 7, scope: { kind: "project", projectNodeId: "P1" }, write: () => {}, end });
    const other = vi.fn();
    feed.subscribe({ githubId: 8, scope: { kind: "project", projectNodeId: "P1" }, write: () => {}, end: other });

    const out = await app.inject({ method: "POST", url: "/auth/logout", cookies: { op_sid: sid! } });
    expect(out.statusCode).toBe(204);
    expect(end).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(feed.size).toBe(1);
  });

  it("disables the person's automation rules and Discord schedules at logout, with a reason", async () => {
    const { app, signIn, store } = await setup();
    const { sid } = await signIn();
    const base = { owner: "o", projectNodeId: "P1", name: "r", definition: {}, disabledReason: null, createdAt: 0, updatedAt: 0 };
    await store.saveRule({ ...base, id: "mine", enabled: true, createdBy: 7 });
    await store.saveRule({ ...base, id: "theirs", enabled: true, createdBy: 8 });
    await store.upsertSchedule({ id: "s-mine", channelId: "c", kind: "standup", localTime: "09:00", timezone: "UTC", createdBy: 7, enabled: true, nextRunAt: 1, lastRunAt: null });

    expect((await app.inject({ method: "POST", url: "/auth/logout", cookies: { op_sid: sid! } })).statusCode).toBe(204);
    expect(await store.getRule("mine")).toMatchObject({ enabled: false, disabledReason: "The creator signed out" });
    expect(await store.getRule("theirs")).toMatchObject({ enabled: true, disabledReason: null });
    expect((await store.schedulesForChannel("c"))[0]).toMatchObject({ enabled: false, disabledReason: "The creator signed out" });
    expect((await app.inject({ url: "/api/me", cookies: { op_sid: sid! } })).statusCode).toBe(401);
  });

  it("answers 401 before validating a body when there is no session", async () => {
    const { app } = await setup();
    const r = await app.inject({ method: "POST", url: "/api/projects/P1/drafts", headers: { "content-type": "application/json" }, payload: { title: "" } });
    expect(r.statusCode).toBe(401);
  });

  it("links a Discord account through a /link code once the signed-in person confirms", async () => {
    const { app, store, signIn } = await setup();
    const code = await store.createLinkCode("discord-1", 60_000);
    const { cb, sid } = await signIn(code);
    expect(cb.headers.location).toBe("http://web/?linked=confirm");
    const linkCookie = cb.cookies.find((c) => c.name === "op_link")!;
    const pending = await app.inject({ url: "/auth/link/pending", cookies: { op_sid: sid!, op_link: linkCookie.value } });
    expect(pending.json()).toEqual({ discordUserId: "discord-1" });
    const confirm = await app.inject({
      method: "POST",
      url: "/auth/link/confirm",
      cookies: { op_sid: sid!, op_link: linkCookie.value },
      headers: { "content-type": "application/json", origin: "http://web" },
      payload: {},
    });
    expect(confirm.statusCode).toBe(200);
    expect(await store.githubIdForDiscord("discord-1")).toBe(7);
  });

  it("does not link a code that Discord user A made when GitHub user B completes sign-in without confirming", async () => {
    const { app, store, signIn } = await setup();
    // Discord user A ran /link and forwarded the URL; GitHub user 7 (B) followed it.
    const code = await store.createLinkCode("discord-A", 60_000);
    const { cb, sid } = await signIn(code);
    expect(await store.githubIdForDiscord("discord-A")).toBeNull();
    const linkCookie = cb.cookies.find((c) => c.name === "op_link")!;
    // A cross-site page cannot confirm on B's behalf, by Origin or by a form post.
    const forged = await app.inject({
      method: "POST",
      url: "/auth/link/confirm",
      cookies: { op_sid: sid!, op_link: linkCookie.value },
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      payload: {},
    });
    expect(forged.statusCode).toBe(403);
    const form = await app.inject({
      method: "POST",
      url: "/auth/link/confirm",
      cookies: { op_sid: sid!, op_link: linkCookie.value },
      headers: { "content-type": "text/plain" },
      payload: "x",
    });
    expect(form.statusCode).toBe(415);
    // Without the session, the cookie alone links nothing.
    const anon = await app.inject({
      method: "POST",
      url: "/auth/link/confirm",
      cookies: { op_link: linkCookie.value },
      headers: { "content-type": "application/json" },
      payload: {},
    });
    expect(anon.statusCode).toBe(401);
    expect(await store.githubIdForDiscord("discord-A")).toBeNull();
    // The code is still unconsumed, waiting for B's explicit choice.
    expect(await store.peekLinkCode(code)).toBe("discord-A");
  });

  it("guards percent-encoded paths by the matched route, and refuses a form-encoded logout", async () => {
    const { app, signIn } = await setup();
    const { sid } = await signIn();
    const encoded = await app.inject({
      method: "POST",
      url: "/auth/%6Cogout",
      cookies: { op_sid: sid! },
      headers: { origin: "https://evil.example", "content-type": "text/plain" },
      payload: "x",
    });
    expect(encoded.statusCode).toBe(403);
    const encodedSite = await app.inject({
      method: "POST",
      url: "/auth/%6Cogout",
      cookies: { op_sid: sid! },
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(encodedSite.statusCode).toBe(403);
    const plain = await app.inject({ method: "POST", url: "/auth/logout", cookies: { op_sid: sid! }, headers: { "content-type": "text/plain" }, payload: "x" });
    expect(plain.statusCode).toBe(415);
    // Still signed in: none of the three ran the logout handler.
    expect((await app.inject({ url: "/api/me", cookies: { op_sid: sid! } })).json()).toMatchObject({ githubId: 7 });
  });

  it("sends a content security policy and nosniff with every response", async () => {
    const { app } = await setup();
    const r = await app.inject({ url: "/healthz" });
    expect(r.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(r.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("tracker webhooks and links in the app", () => {
  /** The app with the given tracker runtime (or none). The tracker's own behaviour is faked in each test. */
  async function appWithTracker(tracker: TrackerRuntime | null) {
    return buildApp({
      store: new MemoryStore(),
      github: createFakeGitHubPort(),
      processor: {} as unknown as JobEventProcessor,
      feed: new LiveFeed({ access: allowAll }),
      sessionSecret: "x".repeat(32),
      webhookSecret: SECRET,
      webUrl: "http://web",
      publicUrl: "http://api",
      tracker,
    });
  }

  it("takes tracker webhooks past the cross-site guard, as GitHub's, because they are signed", async () => {
    const receive = vi.fn(async () => "queued" as const);
    const app = await appWithTracker({ providers: ["jira"], receive } as unknown as TrackerRuntime);
    const r = await app.inject({
      method: "POST",
      url: "/webhooks/jira",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      payload: "{}",
    });
    expect(r.statusCode).toBe(202);
    expect(receive).toHaveBeenCalledOnce();
  });

  it("takes a bridge webhook past the cross-site guard too, since it is signed (B-b)", async () => {
    const receive = vi.fn(async () => "processed" as const);
    const app = await appWithTracker({ providers: ["bridge"], receive } as unknown as TrackerRuntime);
    const r = await app.inject({
      method: "POST",
      url: "/webhooks/bridge",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      payload: '{"event":"ticket.created"}',
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ result: "processed" });
    expect(receive).toHaveBeenCalledOnce();
  });

  it("answers tracker webhooks 'not configured' when no tracker is set up", async () => {
    const app = await appWithTracker(null);
    const r = await app.inject({ method: "POST", url: "/webhooks/linear", headers: { "content-type": "application/json" }, payload: "{}" });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "tracker not configured" });
  });

  it("refuses a cross-site request to a tracker link route before the route runs", async () => {
    const app = await appWithTracker(null);
    const r = await app.inject({
      method: "POST",
      url: "/auth/tracker/confirm",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      payload: {},
    });
    expect(r.statusCode).toBe(403);
  });

  it("guards every mutation except the four signed webhook routes, and any request that matched no route", () => {
    expect(isGuardedMutation("POST", "/webhooks/github")).toBe(false);
    expect(isGuardedMutation("POST", "/webhooks/jira")).toBe(false);
    expect(isGuardedMutation("POST", "/webhooks/linear")).toBe(false);
    expect(isGuardedMutation("POST", "/webhooks/bridge")).toBe(false);
    expect(isGuardedMutation("POST", "/auth/tracker/confirm")).toBe(true);
    expect(isGuardedMutation("POST", undefined)).toBe(true);
    expect(isGuardedMutation("GET", "/webhooks/jira")).toBe(false);
  });
});
