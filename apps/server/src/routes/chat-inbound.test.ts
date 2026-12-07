// Inbound chat commands (D18) through the real app: Slack slash commands and Teams outgoing webhooks, each refused
// without its signature, and the session routes that make link codes and Teams endpoints.
import { randomBytes } from "node:crypto";
import type { ActingGateways } from "@open-project/core";
import { MemoryStore, TokenCipher } from "@open-project/store";
import { registerChat, resetChatRegistry, slackSignature, teamsSignature } from "@open-project/chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app";
import { LiveFeed } from "../live-feed";
import { createFakeGitHubPort } from "../testing/fake-github";

const SLACK_SECRET = "slack-signing-secret";
const NOW = 1_800_000_000;
const TEAMS_TOKEN = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
const RESPONSE_URL = "https://hooks.slack.com/commands/T1/123456/abcDEF";

afterEach(() => resetChatRegistry());

async function start(o: { slackSecret?: string | null; slow?: boolean } = {}) {
  const store = new MemoryStore();
  await store.upsertUser({ githubId: 7, login: "mikey", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  const cipher = new TokenCipher(randomBytes(32).toString("hex"));
  const createDraft = vi.fn(async () => {
    if (o.slow) await new Promise((r) => setTimeout(r, 60));
    return {};
  });
  const status = { id: "F_S", options: [{ id: "o_todo", name: "Todo" }, { id: "o_done", name: "Done" }] };
  const board = {
    id: "PVT_1",
    number: 3,
    title: "Roadmap",
    url: "https://github.com/orgs/acme/projects/3",
    closed: false,
    public: false,
    owner: "acme",
    status,
    fields: [],
    items: [{ id: "PVTI_A", status: status.options[0], content: { type: "DRAFT_ISSUE", id: "D_A", title: "Ship", body: "" }, assignees: [], fields: [] }],
  };
  const setStatus = vi.fn(async () => {});
  const gateways = {
    projects: {
      findProject: vi.fn(async () => ({ id: "PVT_1", number: 3, title: "Roadmap", url: "u", closed: false, owner: "acme" })),
      isPublic: vi.fn(async () => false),
      getProject: vi.fn(async () => board),
      setStatus,
      createDraft,
    },
  } as unknown as ActingGateways;
  const github = createFakeGitHubPort({ forUser: vi.fn(async () => gateways) });
  registerChat({ store, cipher, forUser: (id) => github.forUser(id), registerChecker: false });
  const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "https://web.example",
    publicUrl: "https://api.example",
    slackSigningSecret: o.slackSecret === undefined ? SLACK_SECRET : o.slackSecret,
    chatInbound: { fetchFn: fetchFn as unknown as typeof fetch, nowSec: () => NOW, deadlines: { slack: 20, teams: 20 } },
  });
  const cookie = `op_sid=${encodeURIComponent(app.signCookie(await store.createSession(7, 60_000)))}`;
  const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { cookie, ...(payload === undefined ? {} : { "content-type": "application/json" }) }, ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }) });

  const slack = (fields: Record<string, string>, sign: (body: string) => string = (b) => slackSignature(SLACK_SECRET, String(NOW), b)) => {
    const body = new URLSearchParams({ team_id: "T1", channel_id: "C1", user_id: "U1", command: "/openproject", response_url: RESPONSE_URL, ...fields }).toString();
    return app.inject({
      method: "POST",
      url: "/chat/slack/commands",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": String(NOW), "x-slack-signature": sign(body), origin: "https://slack.com" },
      payload: body,
    });
  };
  const teams = (endpointId: string, text: string, token = TEAMS_TOKEN) => {
    const body = JSON.stringify({
      type: "message",
      text: `<at>open.project</at>&nbsp;${text}`,
      from: { id: "29:x", aadObjectId: "AAD-1", name: "Mikey" },
      conversation: { id: "19:chan@thread.tacv2;messageid=1" },
      channelData: { tenant: { id: "TEN" }, channel: { id: "19:chan@thread.tacv2" } },
    });
    return app.inject({ method: "POST", url: `/chat/teams/${endpointId}`, headers: { "content-type": "application/json", authorization: `HMAC ${teamsSignature(token, body)}` }, payload: body });
  };
  return { app, store, api, slack, teams, createDraft, setStatus, fetchFn, cipher };
}

describe("Slack slash commands", () => {
  it("is off without SLACK_SIGNING_SECRET, and refuses unsigned or stale requests", async () => {
    const off = await start({ slackSecret: null });
    expect((await off.slack({ text: "help" })).statusCode).toBe(404);
    const t = await start();
    expect((await t.slack({ text: "help" }, () => "v0=" + "0".repeat(64))).statusCode).toBe(401);
    expect((await t.slack({ text: "help" }, (b) => slackSignature(SLACK_SECRET, String(NOW - 3600), b))).statusCode).toBe(401);
  });

  it("links with a code made in the web app, then acts as that person, across sites without a session", async () => {
    const t = await start();
    const made = await t.api("POST", "/api/chat/link-code", {});
    expect(made.statusCode).toBe(201);
    const { code } = made.json() as { code: string };
    const linked = await t.slack({ text: `link ${code}` });
    expect(linked.statusCode).toBe(200);
    expect(linked.json()).toMatchObject({ response_type: "ephemeral", text: expect.stringContaining("@mikey") });
    expect((await t.slack({ text: "use acme 3" })).json()).toMatchObject({ response_type: "in_channel" });
    const draft = await t.slack({ text: "draft Ship the bot" });
    expect(draft.json()).toEqual({ response_type: "in_channel", text: "Draft added: Ship the bot", unfurl_links: false, unfurl_media: false });
    expect(t.createDraft).toHaveBeenCalledWith("PVT_1", "Ship the bot");
    expect((await t.api("GET", "/api/chat/identities")).json()).toMatchObject({ identities: [{ platform: "slack", externalUserId: "T1:U1" }] });
  });

  it("holds a slow command and posts the result to response_url when it is ready", async () => {
    const t = await start({ slow: true });
    const code = (await t.api("POST", "/api/chat/link-code", {})).json().code as string;
    await t.slack({ text: `link ${code}` });
    await t.slack({ text: "use acme 3" });
    const held = await t.slack({ text: "draft Late" });
    expect(held.json()).toMatchObject({ response_type: "ephemeral", text: expect.stringContaining("Working on it") });
    await vi.waitFor(() => expect(t.fetchFn).toHaveBeenCalled());
    const [url, init] = t.fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(RESPONSE_URL);
    expect(JSON.parse(String(init.body))).toMatchObject({ response_type: "in_channel", text: "Draft added: Late" });
  });

  it("answers Slack's certificate check", async () => {
    const t = await start();
    expect((await t.slack({ ssl_check: "1" })).statusCode).toBe(200);
  });
});

describe("Teams outgoing webhooks", () => {
  async function endpoint(t: Awaited<ReturnType<typeof start>>) {
    const created = await t.api("POST", "/api/chat/teams-endpoints", { label: "Engineering" });
    expect(created.statusCode).toBe(201);
    const view = created.json() as { id: string; url: string; hasToken: boolean };
    expect(view.url).toBe(`https://api.example/chat/teams/${view.id}`);
    expect(view.hasToken).toBe(false);
    return view.id;
  }

  it("answers nothing until the token is added, then checks every request's HMAC", async () => {
    const t = await start();
    const id = await endpoint(t);
    expect((await t.teams(id, "help")).statusCode).toBe(404);
    expect((await t.api("PUT", `/api/chat/teams-endpoints/${id}/token`, { securityToken: "not a token at all" })).statusCode).toBe(400);
    expect((await t.api("PUT", `/api/chat/teams-endpoints/${id}/token`, { securityToken: TEAMS_TOKEN })).statusCode).toBe(204);
    const listed = (await t.api("GET", "/api/chat/teams-endpoints")).json() as { endpoints: { hasToken: boolean }[] };
    expect(listed.endpoints[0]?.hasToken).toBe(true);
    // The token is sealed, never stored or returned as typed.
    expect(JSON.stringify(listed)).not.toContain(TEAMS_TOKEN);
    expect((await t.store.getTeamsEndpoint(id))?.secretSealed).not.toContain(TEAMS_TOKEN);

    expect((await t.teams(id, "help", Buffer.from("x".repeat(32)).toString("base64"))).statusCode).toBe(401);
    const help = await t.teams(id, "help");
    expect(help.statusCode).toBe(200);
    expect(help.json()).toMatchObject({ type: "message", text: expect.stringContaining("@open.project link CODE") });
  });

  it("links with a code and adds a draft, reading the tenant, channel and sender from the activity", async () => {
    const t = await start();
    const id = await endpoint(t);
    await t.api("PUT", `/api/chat/teams-endpoints/${id}/token`, { securityToken: TEAMS_TOKEN });
    const code = (await t.api("POST", "/api/chat/link-code", {})).json().code as string;
    expect((await t.teams(id, `link ${code}`)).json().text).toContain("@mikey");
    expect(await t.store.githubIdForChatIdentity("teams", "TEN:AAD-1")).toBe(7);
    await t.teams(id, "use acme 3");
    expect(await t.store.getChatInboundChannel("teams", "TEN", "19:chan@thread.tacv2")).toMatchObject({ projectNodeId: "PVT_1" });
    expect((await t.teams(id, "draft From Teams")).json()).toEqual({ type: "message", text: "Draft added: From Teams" });
  });

  it("gives a holding answer when GitHub is slow, and only the creator can delete an endpoint", async () => {
    const t = await start({ slow: true });
    const id = await endpoint(t);
    await t.api("PUT", `/api/chat/teams-endpoints/${id}/token`, { securityToken: TEAMS_TOKEN });
    const code = (await t.api("POST", "/api/chat/link-code", {})).json().code as string;
    await t.teams(id, `link ${code}`);
    await t.teams(id, "use acme 3");
    expect((await t.teams(id, "draft Slow")).json().text).toMatch(/slow to answer/);
    expect((await t.api("DELETE", `/api/chat/teams-endpoints/${id}`, {})).statusCode).toBe(204);
    expect((await t.teams(id, "help")).statusCode).toBe(404);
  });
});

describe("chat accounts in the web app", () => {
  it("unlinks only the signed-in person's own chat accounts", async () => {
    const t = await start();
    await t.store.upsertUser({ githubId: 8, login: "other", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
    await t.store.linkChatIdentity("slack", "T1:U8", 8);
    expect((await t.api("POST", "/api/chat/identities/unlink", { platform: "slack", externalUserId: "T1:U8" })).statusCode).toBe(404);
    expect(await t.store.githubIdForChatIdentity("slack", "T1:U8")).toBe(8);
    await t.store.linkChatIdentity("slack", "T1:U1", 7);
    expect((await t.api("POST", "/api/chat/identities/unlink", { platform: "slack", externalUserId: "T1:U1" })).statusCode).toBe(204);
    expect(await t.store.githubIdForChatIdentity("slack", "T1:U1")).toBeNull();
  });

  it("needs a session for the link code", async () => {
    const t = await start();
    expect((await t.app.inject({ method: "POST", url: "/api/chat/link-code", headers: { "content-type": "application/json" }, payload: "{}" })).statusCode).toBe(401);
  });
});

describe("Slack buttons (block actions)", () => {
  const ACTION_URL = "https://hooks.slack.com/actions/T1/987654/xyzABC";

  async function linkedChannel() {
    const t = await start();
    const code = (await t.api("POST", "/api/chat/link-code", {})).json().code as string;
    await t.slack({ text: `link ${code}` });
    await t.slack({ text: "use acme 3" });
    t.fetchFn.mockClear();
    const click = (payload: Record<string, unknown>, sign: (body: string) => string = (b) => slackSignature(SLACK_SECRET, String(NOW), b)) => {
      const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
      return t.app.inject({
        method: "POST",
        url: "/chat/slack/interactions",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": String(NOW), "x-slack-signature": sign(body), origin: "https://slack.com" },
        payload: body,
      });
    };
    return { ...t, click };
  }
  const move = (over: Record<string, unknown> = {}) => ({
    type: "block_actions",
    team: { id: "T1" },
    user: { id: "U1" },
    channel: { id: "C1" },
    response_url: ACTION_URL,
    actions: [{ action_id: "refresh", block_id: "board" }],
    ...over,
  });

  it("acknowledges at once and replaces the board through the action's response_url, across sites", async () => {
    const t = await linkedChannel();
    const r = await t.click(move());
    expect(r.statusCode).toBe(200);
    await vi.waitFor(() => expect(t.fetchFn).toHaveBeenCalled());
    const [url, init] = t.fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(ACTION_URL);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ replace_original: true, text: expect.stringContaining("Roadmap") });
    expect(JSON.stringify(body.blocks)).toContain("item:PVTI_A");
  });

  it("moves a card as the linked Slack user", async () => {
    const t = await linkedChannel();
    await t.click(move({ actions: [{ action_id: "move", block_id: "item:PVTI_A", selected_option: { value: "o_done" } }] }));
    await vi.waitFor(() => expect(t.fetchFn).toHaveBeenCalled());
    expect(t.setStatus).toHaveBeenCalledWith("PVT_1", "PVTI_A", "F_S", "o_done");
    expect(JSON.parse(String((t.fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({ replace_original: true });
  });

  it("tells a Slack user who isn't linked to link first, privately", async () => {
    const t = await linkedChannel();
    await t.click(move({ user: { id: "U_OTHER" } }));
    await vi.waitFor(() => expect(t.fetchFn).toHaveBeenCalled());
    expect(JSON.parse(String((t.fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({
      response_type: "ephemeral",
      replace_original: false,
      text: expect.stringContaining("Link your GitHub account first"),
    });
    expect(t.setStatus).not.toHaveBeenCalled();
  });

  it("refuses an unsigned click, a response_url that isn't Slack's, and is off without the signing secret", async () => {
    const t = await linkedChannel();
    expect((await t.click(move(), () => "v0=" + "0".repeat(64))).statusCode).toBe(401);
    expect((await t.click(move({ response_url: "https://evil.example/actions/T1/1/a" }))).statusCode).toBe(400);
    expect(t.fetchFn).not.toHaveBeenCalled();
    const off = await start({ slackSecret: null });
    expect((await off.app.inject({ method: "POST", url: "/chat/slack/interactions", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "payload=%7B%7D" })).statusCode).toBe(404);
  });

  it("acknowledges and ignores anything that isn't a block action", async () => {
    const t = await linkedChannel();
    expect((await t.click({ type: "view_submission" })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.fetchFn).not.toHaveBeenCalled();
  });
});
