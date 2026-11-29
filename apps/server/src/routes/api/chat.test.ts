// Chat channel routes (DESIGN.md 5.9) through the real app, with the fake GitHub port. No webhook is called.
import { randomBytes } from "node:crypto";
import { NotFoundError, type ActingGateways } from "@open-project/core";
import { MemoryStore, TokenCipher } from "@open-project/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { chatChannelId, registerChat, resetChatRegistry } from "@open-project/chat";

const SLACK = "https://hooks.slack.com/services/T00000000/B00000000/SECRETSECRETSECRET";

afterEach(() => resetChatRegistry());

/** Person 7 reads and writes P1; person 8 reads it only; person 9 cannot read it. */
function gatewaysFor(githubId: number): ActingGateways {
  return {
    viewerId: githubId,
    projects: {
      getProjectOwner: vi.fn(async (id: string) => {
        if (id === "P1" && (githubId === 7 || githubId === 8)) return "o";
        throw new NotFoundError(`Project ${id}`);
      }),
      // ProjectGateway.viewerCanUpdate (ProjectV2.viewerCanUpdate), used when no canWriteProject is injected.
      viewerCanUpdate: vi.fn(async (id: string) => id === "P1" && githubId === 7),
    },
  } as unknown as ActingGateways;
}

async function start(opts: { register?: boolean; writers?: number[]; coreWriteCheck?: boolean } = {}) {
  const store = new MemoryStore();
  const cipher = new TokenCipher(randomBytes(32).toString("hex"));
  const forUser = vi.fn(async (id: number) => gatewaysFor(id));
  const github = createFakeGitHubPort({ forUser });
  if (opts.register !== false) {
    const writers = opts.writers;
    registerChat({
      store,
      cipher,
      forUser: (id) => github.forUser(id),
      now: () => 1_700_000_000_000,
      registerChecker: false,
      // Without writers, the check is "not available" (null). coreWriteCheck leaves it to core's viewerCanUpdate.
      canWriteProject: opts.coreWriteCheck
        ? undefined
        : async (g) => (writers ? writers.includes((g as unknown as { viewerId: number }).viewerId) : null),
    });
  }
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
  });
  const cookies = new Map<number, string>();
  for (const id of [7, 8, 9]) cookies.set(id, `op_sid=${encodeURIComponent(app.signCookie(await store.createSession(id, 60_000)))}`);
  async function call(as: number, method: "GET" | "POST" | "DELETE", url: string, body?: unknown) {
    const headers: Record<string, string> = { cookie: cookies.get(as)! };
    if (method !== "GET") headers["content-type"] = "application/json";
    return app.inject({ method, url, headers, payload: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  }
  return { app, store, cipher, forUser, call };
}

const id = chatChannelId("P1", "slack", SLACK);

describe("POST /api/chat/channels", () => {
  it("creates a mapping with a sealed URL and answers 201 {id}", async () => {
    const { call, store, cipher } = await start();
    const res = await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ id });
    expect(res.body).not.toContain("hooks.slack.com");
    const row = (await store.getChatChannel(id))!;
    expect(row.webhookUrlSealed).not.toBe(SLACK);
    expect(cipher.open(row.webhookUrlSealed)).toBe(SLACK);
    expect(row).toMatchObject({ owner: "o", linkedBy: 7, projectNodeId: "P1" });
  });

  it("answers 403 when the caller cannot read the project", async () => {
    const { call, store } = await start();
    const res = await call(9, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" });
    expect(res.statusCode).toBe(403);
    expect(await store.getChatChannel(id)).toBeNull();
  });

  it("answers 400 for a URL outside the allowlist, without echoing it", async () => {
    const { call, forUser } = await start();
    const res = await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: "https://evil.example/services/T0/B0/SECRET", projectId: "P1" });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain("SECRET");
    expect(res.body).not.toContain("evil.example");
    expect(forUser).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown platform", { platform: "discord", webhookUrl: SLACK, projectId: "P1" }],
    ["a missing projectId", { platform: "slack", webhookUrl: SLACK }],
    ["a malformed projectId", { platform: "slack", webhookUrl: SLACK, projectId: "P 1" }],
    ["a URL longer than 2048", { platform: "slack", webhookUrl: `${SLACK}${"x".repeat(2048)}`, projectId: "P1" }],
  ])("answers 400 for %s", async (_label, body) => {
    const { call } = await start();
    expect((await call(7, "POST", "/api/chat/channels", body)).statusCode).toBe(400);
  });

  it("answers 503 when registerChat has not run", async () => {
    const { call } = await start({ register: false });
    expect((await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" })).statusCode).toBe(503);
  });

  it("answers 401 without a session", async () => {
    const { app } = await start();
    const res = await app.inject({ method: "POST", url: "/api/chat/channels", headers: { "content-type": "application/json" }, payload: "{}" });
    expect(res.statusCode).toBe(401);
  });
});

describe("GET /api/chat/channels", () => {
  it("lists id, platform and createdAt for a reader, never the URL", async () => {
    const { call } = await start();
    await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" });
    const res = await call(8, "GET", "/api/chat/channels?projectId=P1");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ id, platform: "slack", createdAt: 1_700_000_000_000 }]);
    expect(res.body).not.toContain("hooks");
    expect(res.body).not.toContain("v1:");
  });

  it("answers 403 to a caller who cannot read the project, and 400 without projectId", async () => {
    const { call } = await start();
    expect((await call(9, "GET", "/api/chat/channels?projectId=P1")).statusCode).toBe(403);
    expect((await call(7, "GET", "/api/chat/channels")).statusCode).toBe(400);
  });
});

describe("DELETE /api/chat/channels/:id", () => {
  it("lets a reader with write access remove a mapping someone else created (204)", async () => {
    const { call, store } = await start({ writers: [8] });
    await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" });
    const res = await call(8, "DELETE", `/api/chat/channels/${id}`);
    expect(res.statusCode).toBe(204);
    expect(await store.getChatChannel(id)).toBeNull();
  });

  it("answers 403 to a reader without write access", async () => {
    const { call, store } = await start({ writers: [] });
    await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" });
    expect((await call(8, "DELETE", `/api/chat/channels/${id}`)).statusCode).toBe(403);
    expect(await store.getChatChannel(id)).not.toBeNull();
  });

  it("answers 404 to a caller who cannot read the project, and for an unknown id", async () => {
    const { call, store } = await start({ writers: [7, 8, 9] });
    await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" });
    expect((await call(9, "DELETE", `/api/chat/channels/${id}`)).statusCode).toBe(404);
    expect((await call(7, "DELETE", `/api/chat/channels/${"0".repeat(64)}`)).statusCode).toBe(404);
    expect(await store.getChatChannel(id)).not.toBeNull();
  });

  it("answers 400 for an id that is not 64 hex characters", async () => {
    const { call } = await start();
    expect((await call(7, "DELETE", "/api/chat/channels/not-an-id")).statusCode).toBe(400);
  });

  it("with core's viewerCanUpdate, a writer removes someone else's mapping and the creator without write access cannot", async () => {
    const { call, store, forUser } = await start({ coreWriteCheck: true });
    expect((await call(8, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" })).statusCode).toBe(201);
    expect((await call(8, "DELETE", `/api/chat/channels/${id}`)).statusCode).toBe(403);
    expect(await store.getChatChannel(id)).not.toBeNull();
    expect((await call(7, "DELETE", `/api/chat/channels/${id}`)).statusCode).toBe(204);
    expect(await store.getChatChannel(id)).toBeNull();
    const seven = (await forUser.mock.results.at(-1)!.value) as { projects: { viewerCanUpdate: ReturnType<typeof vi.fn> } };
    expect(seven.projects.viewerCanUpdate).toHaveBeenCalledWith("P1");
  });

  it("without a core write check, lets the creator remove their own mapping and refuses others", async () => {
    const { call, store } = await start();
    await call(7, "POST", "/api/chat/channels", { platform: "slack", webhookUrl: SLACK, projectId: "P1" });
    expect((await call(8, "DELETE", `/api/chat/channels/${id}`)).statusCode).toBe(403);
    expect((await call(7, "DELETE", `/api/chat/channels/${id}`)).statusCode).toBe(204);
    expect(await store.getChatChannel(id)).toBeNull();
  });
});
