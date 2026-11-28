import type { ProjectGateway } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { EventProcessor, signGitHubPayload } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "./app";
import { LiveFeed } from "./live-feed";
import type { GitHubPort } from "./ports";

const SECRET = "whsec";

async function setup() {
  const store = new MemoryStore();
  const feed = new LiveFeed();
  const sink = vi.fn();
  const processor = new EventProcessor(store).use(feed).use({ name: "spy", handle: sink });
  const gateway = {
    listProjects: vi.fn(async () => [{ id: "P1", number: 1, title: "Roadmap", url: "u", closed: false }]),
    createDraft: vi.fn(async (_p: string, title: string) => ({ id: "I1", status: null, content: { type: "DRAFT_ISSUE", id: "D", title, body: "" } })),
    getProjectOwner: vi.fn(async () => "o"),
  } as unknown as ProjectGateway;
  const github: GitHubPort = {
    authorizeUrl: (state) => `https://github.com/login/oauth/authorize?state=${state}`,
    completeLogin: vi.fn(async () => {
      await store.upsertUser({ githubId: 7, login: "mikey", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
      return { githubId: 7, login: "mikey" };
    }),
    gatewayForUser: vi.fn(async () => gateway),
    installationIdForOwner: vi.fn(async () => 42),
  };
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

  return { app, store, sink, gateway, github, signIn };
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

  it("rejects bad signatures", async () => {
    const { app, sink } = await setup();
    const r = await app.inject({ method: "POST", url: "/webhooks/github", payload: body, headers: headers("sha256=nope") });
    expect(r.statusCode).toBe(401);
    expect(sink).not.toHaveBeenCalled();
  });

  it("dispatches signed deliveries exactly once", async () => {
    const { app, sink } = await setup();
    const send = () => app.inject({ method: "POST", url: "/webhooks/github", payload: body, headers: headers(signGitHubPayload(SECRET, body)) });
    expect((await send()).json()).toEqual({ result: "dispatched" });
    expect((await send()).json()).toEqual({ result: "duplicate" });
    expect(sink).toHaveBeenCalledOnce();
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
    expect(github.gatewayForUser).toHaveBeenCalledWith(7);
  });

  it("validates bodies and refuses non-JSON mutations", async () => {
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
  });

  it("links a Discord account through a /link code", async () => {
    const { store, signIn } = await setup();
    const code = await store.createLinkCode("discord-1", 60_000);
    const { cb } = await signIn(code);
    expect(cb.headers.location).toBe("http://web/?linked=discord");
    expect(await store.githubIdForDiscord("discord-1")).toBe(7);
  });
});

describe("LiveFeed", () => {
  it("scopes events to the subscribed project and owner and strips content", () => {
    const feed = new LiveFeed();
    const got: unknown[] = [];
    feed.subscribe("P1", "O", (m) => got.push(m));
    const base = { deliveryId: "d", installationId: 1, actor: null, contentNodeId: null, repository: "o/secret", title: "Secret", url: "u", number: 1 };
    feed.handle({ ...base, kind: "project_item.edited", subject: "project_item", action: "edited", owner: "o", nodeId: "I1", projectNodeId: "P1" });
    feed.handle({ ...base, kind: "project_item.edited", subject: "project_item", action: "edited", owner: "o", nodeId: "I2", projectNodeId: "P2" });
    feed.handle({ ...base, kind: "issue.edited", subject: "issue", action: "edited", owner: "o", nodeId: "IS1", projectNodeId: null });
    feed.handle({ ...base, kind: "issue.edited", subject: "issue", action: "edited", owner: "other", nodeId: "IS2", projectNodeId: null });
    expect(got).toEqual([
      { kind: "project_item.edited", nodeId: "I1", projectNodeId: "P1" },
      { kind: "issue.edited", nodeId: "IS1", projectNodeId: null },
    ]);
  });
});
