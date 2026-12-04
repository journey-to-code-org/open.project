import { GitHubRequestError, GraphQLRequestError, NotFoundError, parseIntakeTemplate, renderIntakeBody, type ActingGateways, type RepoInfo } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { intakeMarker } from "./intake";

const USER = 7;
const BASE = "/api/repos/acme/widgets";

// A form with a required input, a textarea, a dropdown, and a checkbox the client must tick.
const FORM = `name: Request a change
description: Ask for a change to the site
title: "[Request] "
labels: ["request", "missing-label"]
projects: ["acme/3", "acme/9"]
body:
  - type: input
    id: summary
    attributes:
      label: Summary
    validations:
      required: true
  - type: textarea
    id: details
    attributes:
      label: Details
  - type: dropdown
    id: area
    attributes:
      label: Area
      options:
        - Web
        - API
  - type: checkboxes
    id: terms
    attributes:
      label: Checklist
      options:
        - label: I read the guide
          required: true
`;

const BROKEN = "name: Broken Form\n";

// A second file under the same name apart from its extension. It shares the slug "request", so only the first is reachable.
const SECOND_FORM = FORM.replace("Request a change", "Second request").replace('title: "[Request] "', 'title: "[Second] "');

const ANSWERS = { summary: "The menu overlaps", details: "On narrow screens", area: "Web", terms: ["I read the guide"] };
const SUBMIT = { title: "  Fix the menu  ", answers: ANSWERS };
const ISSUE_URL = "https://github.com/acme/widgets/issues/41";

function repoInfo(over: Partial<RepoInfo> = {}): RepoInfo {
  return {
    id: "R_1",
    owner: "acme",
    name: "widgets",
    nameWithOwner: "acme/widgets",
    visibility: "PRIVATE",
    defaultBranch: "main",
    archived: false,
    viewerPermission: "WRITE",
    hasDiscussionsEnabled: true,
    hasIssuesEnabled: true,
    ...over,
  };
}

interface Setup {
  repo?: Partial<RepoInfo>;
  forms?: { slug: string; text: string }[];
  labels?: { id: string; name: string }[];
  /** Boards that resolve, keyed "owner#number". Any other reference does not resolve. */
  boards?: Record<string, string>;
}

/** The acting gateways a route reads and writes through, as mocks. */
function fakeGateways(setup: Setup = {}) {
  return {
    repos: {
      getRepo: vi.fn(async () => repoInfo(setup.repo)),
      findLabelId: vi.fn(async (_owner: string, _name: string, label: string) => setup.labels?.find((l) => l.name === label)?.id ?? null),
      readIntakeTemplates: vi.fn(async () => setup.forms ?? []),
    },
    projects: {
      findProjectId: vi.fn(async (owner: string, number: number) => {
        const id = setup.boards?.[`${owner}#${number}`];
        if (!id) throw new NotFoundError(`Project ${owner}#${number}`);
        return id;
      }),
    },
    issues: {
      create: vi.fn(async (_repoId: string, _input: { title: string; body?: string }) => ({ id: "I_9", number: 41, url: ISSUE_URL })),
      findCreatedWithMarker: vi.fn(async (_o: string, _n: string, _login: string, _since: string, _marker: string): Promise<{ number: number; url: string } | null> => null),
    },
  };
}

async function start(gateways: ReturnType<typeof fakeGateways>, sessionTtlMs = 60_000) {
  const store = new MemoryStore();
  // The signed-in person is known to the store, as after sign-in: the resend lookup searches their issues by login.
  for (const githubId of [USER, 8]) {
    await store.upsertUser({ githubId, login: `user-${githubId}`, tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  }
  const forUser = vi.fn(async () => gateways as unknown as ActingGateways);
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
  const sid = await store.createSession(USER, sessionTtlMs);
  const cookie = `op_sid=${encodeURIComponent(app.signCookie(sid))}`;
  return {
    app,
    forUser,
    get: (url: string) => app.inject({ method: "GET", url, headers: { cookie } }),
    post: (url: string, payload: unknown) =>
      app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/json" }, payload: JSON.stringify(payload) }),
    /** A POST signed in as another person, for the request id rule that keys each id to its person. */
    postAs: async (githubId: number, url: string, payload: unknown) => {
      const other = await store.createSession(githubId, sessionTtlMs);
      const otherCookie = `op_sid=${encodeURIComponent(app.signCookie(other))}`;
      return app.inject({ method: "POST", url, headers: { cookie: otherCookie, "content-type": "application/json" }, payload: JSON.stringify(payload) });
    },
  };
}

describe("GET /api/repos/:owner/:repo/intake", () => {
  it("lists a valid form with its fields, and reports an invalid one by slug and reason, never by its YAML", async () => {
    const { get } = await start(fakeGateways({ forms: [{ slug: "request", text: FORM }, { slug: "broken", text: BROKEN }] }));
    const res = await get(`${BASE}/intake`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      templates: { slug: string; name: string; titlePrefix: string; fields: { id: string }[] }[];
      skipped: { slug: string; reason: string }[];
    };
    expect(body.templates.map((t) => t.slug)).toEqual(["request"]);
    expect(body.templates[0]).toMatchObject({ name: "Request a change", titlePrefix: "[Request] " });
    expect(Object.keys(body.templates[0] ?? {}).sort()).toEqual(["description", "fields", "name", "slug", "titlePrefix"]);
    expect(body.templates[0]?.fields.map((f) => f.id)).toEqual(["summary", "details", "area", "terms"]);
    expect(body.skipped.map((s) => s.slug)).toEqual(["broken"]);
    expect(body.skipped[0]?.reason.length).toBeGreaterThan(0);
    expect(res.body).not.toContain("Broken Form");
  });

  it("lists the first of two files that share a name, and skips the other with the reason", async () => {
    const { get } = await start(fakeGateways({ forms: [{ slug: "request", text: FORM }, { slug: "request", text: SECOND_FORM }] }));
    const res = await get(`${BASE}/intake`);
    const body = res.json() as { templates: { name: string }[]; skipped: { slug: string; reason: string }[] };
    expect(body.templates.map((t) => t.name)).toEqual(["Request a change"]);
    expect(body.skipped).toEqual([{ slug: "request", reason: expect.stringContaining("same file name") }]);
  });

  it("answers 404 when the repository is not readable", async () => {
    const gateways = fakeGateways();
    gateways.repos.getRepo.mockRejectedValueOnce(new NotFoundError("acme/widgets"));
    const { get } = await start(gateways);
    const res = await get(`${BASE}/intake`);
    expect(res.statusCode).toBe(404);
  });

  it("answers 401 without a session", async () => {
    const { app } = await start(fakeGateways({ forms: [{ slug: "request", text: FORM }] }));
    const res = await app.inject({ method: "GET", url: `${BASE}/intake` });
    expect(res.statusCode).toBe(401);
  });
});

describe("POST /api/repos/:owner/:repo/intake/:slug", () => {
  const expectedBody = renderIntakeBody(parseIntakeTemplate("request", FORM), ANSWERS);
  const REQUEST_ID = "req-7f3a9c10";
  const SUBMIT_URL = `${BASE}/intake/request`;

  it("creates the issue as the signed-in person, with the title prefix, the rendered body, and the labels and boards that resolve", async () => {
    const gateways = fakeGateways({
      forms: [{ slug: "request", text: FORM }],
      labels: [{ id: "LA_request", name: "request" }],
      boards: { "acme#3": "PVT_3", "acme#9": "PVT_9" },
    });
    const { forUser, post } = await start(gateways);
    const res = await post(`${BASE}/intake/request`, SUBMIT);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ number: 41, url: ISSUE_URL, skipped: { labels: ["missing-label"], projects: [] } });
    // The client's own gateways create the issue, not an installation (ADR 0003).
    expect(forUser).toHaveBeenCalledWith(USER);
    expect(gateways.issues.create).toHaveBeenCalledWith("R_1", {
      title: "[Request] Fix the menu",
      body: expectedBody,
      labelIds: ["LA_request"],
      projectV2Ids: ["PVT_3", "PVT_9"],
    });
  });

  it("reports a board that does not resolve and still creates the issue", async () => {
    const gateways = fakeGateways({
      forms: [{ slug: "request", text: FORM }],
      labels: [{ id: "LA_request", name: "request" }, { id: "LA_missing", name: "missing-label" }],
      boards: { "acme#3": "PVT_3" },
    });
    const { post } = await start(gateways);
    const res = await post(`${BASE}/intake/request`, SUBMIT);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ skipped: { labels: [], projects: ["acme/9"] } });
    expect(gateways.issues.create).toHaveBeenCalledWith("R_1", expect.objectContaining({ projectV2Ids: ["PVT_3"] }));
  });

  it("leaves out the label and board lists when none resolve, and reports every reference as skipped", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const res = await post(`${BASE}/intake/request`, SUBMIT);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      number: 41,
      url: ISSUE_URL,
      skipped: { labels: ["request", "missing-label"], projects: ["acme/3", "acme/9"] },
    });
    expect(gateways.issues.create).toHaveBeenCalledWith("R_1", { title: "[Request] Fix the menu", body: expectedBody });
  });

  it("answers 400 with errors keyed by field id, and creates nothing", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const res = await post(`${BASE}/intake/request`, { title: "   ", answers: { details: "x", area: "Web", terms: ["I read the guide"] } });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: string; errors: Record<string, string> };
    expect(body.error).toBe("Check the highlighted fields.");
    expect(Object.keys(body.errors).sort()).toEqual(["summary", "title"]);
    expect(gateways.issues.create).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown slug and for a form that does not parse, and creates nothing", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }, { slug: "broken", text: BROKEN }] });
    const { post } = await start(gateways);
    const unknown = await post(`${BASE}/intake/nope`, SUBMIT);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: "Unknown request form" });
    const broken = await post(`${BASE}/intake/broken`, SUBMIT);
    expect(broken.statusCode).toBe(404);
    expect(broken.json()).toEqual({ error: "Unknown request form" });
    expect(gateways.issues.create).not.toHaveBeenCalled();
  });

  it("answers 422 on a PUBLIC repository without visibilityConfirm and creates nothing; with it, creates", async () => {
    const gateways = fakeGateways({ repo: { visibility: "PUBLIC" }, forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const refused = await post(`${BASE}/intake/request`, SUBMIT);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ gate: "visibility" });
    expect(gateways.issues.create).not.toHaveBeenCalled();
    const confirmed = await post(`${BASE}/intake/request`, { ...SUBMIT, visibilityConfirm: "PUBLIC" });
    expect(confirmed.statusCode).toBe(201);
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("posts to the form the list shows for a shared name, and never to the other", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }, { slug: "request", text: SECOND_FORM }] });
    const { post } = await start(gateways);
    const res = await post(`${BASE}/intake/request`, SUBMIT);
    expect(res.statusCode).toBe(201);
    expect(gateways.issues.create).toHaveBeenCalledWith("R_1", expect.objectContaining({ title: "[Request] Fix the menu" }));
  });

  it("answers 409 when the repository has issues turned off, before reading the forms, and creates nothing", async () => {
    const gateways = fakeGateways({ repo: { hasIssuesEnabled: false }, forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const res = await post(`${BASE}/intake/request`, SUBMIT);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "Issues are turned off on this repository" });
    expect(gateways.repos.readIntakeTemplates).not.toHaveBeenCalled();
    expect(gateways.issues.create).not.toHaveBeenCalled();
  });

  it("looks up each distinct label by its name, and each distinct board once, so no id is sent twice", async () => {
    const duplicated = FORM.replace('labels: ["request", "missing-label"]', 'labels: ["request", "request"]').replace(
      'projects: ["acme/3", "acme/9"]',
      'projects: ["acme/3", "acme/3"]',
    );
    const gateways = fakeGateways({
      forms: [{ slug: "request", text: duplicated }],
      labels: [{ id: "LA_request", name: "request" }],
      boards: { "acme#3": "PVT_3" },
    });
    const { post } = await start(gateways);
    const res = await post(`${BASE}/intake/request`, SUBMIT);
    expect(res.statusCode).toBe(201);
    expect(gateways.repos.findLabelId).toHaveBeenCalledTimes(1);
    expect(gateways.repos.findLabelId).toHaveBeenCalledWith("acme", "widgets", "request");
    expect(gateways.projects.findProjectId).toHaveBeenCalledTimes(1);
    expect(gateways.issues.create).toHaveBeenCalledWith("R_1", expect.objectContaining({ labelIds: ["LA_request"], projectV2Ids: ["PVT_3"] }));
  });

  it("skips a board the client cannot read, and fails the whole request on any other GitHub failure, creating nothing", async () => {
    const unreadable = fakeGateways({ forms: [{ slug: "request", text: FORM }], boards: { "acme#9": "PVT_9" } });
    // What the acting gateways hand the route for a GraphQL FORBIDDEN: gateways.ts maps it to a 403 before the route sees it.
    unreadable.projects.findProjectId.mockRejectedValueOnce(new GitHubRequestError(403, "Resource not accessible"));
    const { post } = await start(unreadable);
    const skipped = await post(`${BASE}/intake/request`, SUBMIT);
    expect(skipped.statusCode).toBe(201);
    expect(skipped.json()).toMatchObject({ skipped: { projects: ["acme/3"] } });
    expect(unreadable.issues.create).toHaveBeenCalledWith("R_1", expect.objectContaining({ projectV2Ids: ["PVT_9"] }));

    const limited = fakeGateways({ forms: [{ slug: "request", text: FORM }], boards: { "acme#3": "PVT_3", "acme#9": "PVT_9" } });
    limited.projects.findProjectId.mockRejectedValueOnce(new GraphQLRequestError("RATE_LIMITED", "API rate limit exceeded", 429));
    const { post: postLimited } = await start(limited);
    const failed = await postLimited(`${BASE}/intake/request`, SUBMIT);
    expect(failed.statusCode).toBe(429);
    expect(limited.issues.create).not.toHaveBeenCalled();
  });

  it("with one request id, two posts create one issue and both answer with its number", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const first = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    const second = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect(second.json()).toMatchObject({ number: 41, url: ISSUE_URL });
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("with one request id, two posts sent at the same time create one issue", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const [first, second] = await Promise.all([post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID }), post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })]);
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(second.json()).toEqual(first.json());
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("answers 409 when a request id is reused for a different request, and creates nothing", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const first = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(first.statusCode).toBe(201);
    const other = await post(SUBMIT_URL, { ...SUBMIT, title: "Fix the footer", requestId: REQUEST_ID });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toEqual({ error: "This request id was already used for a different request." });
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("a retry after the form's label and title prefix changed is the same request, so it gets the first answer and creates nothing", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const first = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(first.statusCode).toBe(201);
    // The owners edit the form between the two attempts. The answers are the same, so the retry is the same request.
    const EDITED = FORM.replace("label: Summary", "label: Short summary").replace('title: "[Request] "', 'title: "[Change] "');
    expect(EDITED).toContain("label: Short summary");
    expect(EDITED).toContain('title: "[Change] "');
    gateways.repos.readIntakeTemplates.mockResolvedValue([{ slug: "request", text: EDITED }]);
    const retried = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(retried.statusCode).toBe(201);
    expect(retried.json()).toEqual(first.json());
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("a retry whose answers arrive in another key order, or with spaces around the text, is the same request", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const first = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(first.statusCode).toBe(201);
    const reordered = {
      title: "Fix the menu",
      answers: { terms: ["I read the guide"], area: "Web", details: " On narrow screens ", summary: "The menu overlaps" },
      requestId: REQUEST_ID,
    };
    const retried = await post(SUBMIT_URL, reordered);
    expect(retried.statusCode).toBe(201);
    expect(retried.json()).toEqual(first.json());
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("forgets a request id whose create failed, so the same id creates on the next post", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    gateways.issues.create.mockRejectedValueOnce(new GitHubRequestError(502, "GitHub is down"));
    const { post } = await start(gateways);
    const failed = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({ error: "GitHub is unavailable" });
    const retried = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(retried.statusCode).toBe(201);
    expect(retried.json()).toMatchObject({ number: 41 });
    expect(gateways.issues.create).toHaveBeenCalledTimes(2);
  });

  it("without a request id, two posts create two issues", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    expect((await post(SUBMIT_URL, SUBMIT)).statusCode).toBe(201);
    expect((await post(SUBMIT_URL, SUBMIT)).statusCode).toBe(201);
    expect(gateways.issues.create).toHaveBeenCalledTimes(2);
  });

  it("a 400 with a request id stores nothing, so a valid post with the same id creates", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const refused = await post(SUBMIT_URL, { title: "   ", answers: SUBMIT.answers, requestId: REQUEST_ID });
    expect(refused.statusCode).toBe(400);
    expect(gateways.issues.create).not.toHaveBeenCalled();
    const created = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(created.statusCode).toBe(201);
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("a 422 visibility gate with a request id stores nothing, so the confirmed post with the same id creates", async () => {
    const gateways = fakeGateways({ repo: { visibility: "PUBLIC" }, forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    expect((await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(422);
    const confirmed = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID, visibilityConfirm: "PUBLIC" });
    expect(confirmed.statusCode).toBe(201);
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("treats a differently cased URL as the same repository for a request id, so the id creates once", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const first = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    const second = await post(`/api/repos/Acme/Widgets/intake/request`, { ...SUBMIT, requestId: REQUEST_ID });
    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("keys a request id to the signed-in person, so another person's post with the same id creates", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post, postAs } = await start(gateways);
    expect((await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(201);
    expect((await postAs(8, SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(201);
    expect(gateways.issues.create).toHaveBeenCalledTimes(2);
  });

  it("forgets a request id after 24 hours, so the same id creates again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
      const { post } = await start(gateways, 48 * 60 * 60 * 1000);
      expect((await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(201);
      vi.setSystemTime(new Date("2026-01-01T23:59:00Z"));
      expect((await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(201);
      expect(gateways.issues.create).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
      expect((await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(201);
      expect(gateways.issues.create).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a request id that is too short, too long, or has other characters, from the schema", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    for (const requestId of ["short", "x".repeat(65), "has space!!"]) {
      const res = await post(SUBMIT_URL, { ...SUBMIT, requestId });
      expect(res.statusCode, requestId).toBe(400);
    }
    expect(gateways.issues.create).not.toHaveBeenCalled();
  });

  it("refuses a body with an unknown key, or a visibilityConfirm other than PUBLIC, from the schema", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    const unknownKey = await post(`${BASE}/intake/request`, { ...SUBMIT, extra: true });
    expect(unknownKey.statusCode).toBe(400);
    expect((unknownKey.json() as { error: string }).error).toMatch(/^body\b/);
    const otherConfirm = await post(`${BASE}/intake/request`, { ...SUBMIT, visibilityConfirm: "YES" });
    expect(otherConfirm.statusCode).toBe(400);
    expect(gateways.issues.create).not.toHaveBeenCalled();
  });

  it("answers 401 without a session", async () => {
    const { app } = await start(fakeGateways({ forms: [{ slug: "request", text: FORM }] }));
    const res = await app.inject({
      method: "POST",
      url: `${BASE}/intake/request`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify(SUBMIT),
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("intake resend recovery (a create whose answer was lost)", () => {
  const REQUEST_ID = "req-7f3a9c10";
  const SUBMIT_URL = `${BASE}/intake/request`;
  it("marks the issue with a hidden hash of the person, the repository and the request id, never the id itself", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    expect((await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(201);
    const body = gateways.issues.create.mock.calls[0]![1].body ?? "";
    const marker = intakeMarker(USER, "R_1", REQUEST_ID);
    expect(body.endsWith(`\n\n${marker}`)).toBe(true);
    expect(body).not.toContain(REQUEST_ID);
    expect(marker).toMatch(/^<!-- open-project-request [0-9a-f]{32} -->$/);
    expect(intakeMarker(8, "R_1", REQUEST_ID)).not.toBe(marker);
    expect(gateways.issues.findCreatedWithMarker).toHaveBeenCalledWith("acme", "widgets", `user-${USER}`, expect.any(String), marker);
  });

  it("answers with the issue GitHub made when the create failed after making it, and creates nothing more", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    gateways.issues.create.mockRejectedValueOnce(new GitHubRequestError(502, "GitHub timed out"));
    // Nothing before the create; the issue is there when the failure is checked.
    gateways.issues.findCreatedWithMarker.mockResolvedValueOnce(null).mockResolvedValueOnce({ number: 41, url: ISSUE_URL });
    const { post } = await start(gateways);
    const res = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ number: 41, url: ISSUE_URL, skipped: { labels: [], projects: [] }, recovered: true });
    expect(gateways.issues.create).toHaveBeenCalledTimes(1);
  });

  it("finds the earlier issue on a resend after a restart, when the server no longer remembers the request id", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    gateways.issues.findCreatedWithMarker.mockResolvedValue({ number: 41, url: ISSUE_URL });
    const { post } = await start(gateways);
    const res = await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID });
    expect(res.json()).toMatchObject({ number: 41, recovered: true });
    expect(gateways.issues.create).not.toHaveBeenCalled();
  });

  it("keeps GitHub's error when the failed create left no issue, or the lookup fails too", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    gateways.issues.create.mockRejectedValue(new GitHubRequestError(502, "GitHub is down"));
    gateways.issues.findCreatedWithMarker.mockResolvedValueOnce(null).mockRejectedValueOnce(new GitHubRequestError(502, "still down"));
    const { post } = await start(gateways);
    expect((await post(SUBMIT_URL, { ...SUBMIT, requestId: REQUEST_ID })).statusCode).toBe(502);
  });

  it("does not search without a request id", async () => {
    const gateways = fakeGateways({ forms: [{ slug: "request", text: FORM }] });
    const { post } = await start(gateways);
    expect((await post(SUBMIT_URL, SUBMIT)).statusCode).toBe(201);
    expect(gateways.issues.findCreatedWithMarker).not.toHaveBeenCalled();
    expect(gateways.issues.create.mock.calls[0]![1].body).not.toContain("open-project-request");
  });
});
