// The signed-in person's owner notices (DESIGN.md 2.4, 3.9): the list resolves project names as that person, and a
// dismiss clears the pending flag on their own mappings and their own notices only. No GitHub write is made.
import { NotFoundError, type ActingGateways } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";

const json = { "content-type": "application/json" };
const NO_TOKENS = { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null };

/** What the notices list reads for a project: the cheap summary (ProjectGateway.getProjectSummary), title included. */
const roadmap = { id: "P1", number: 3, title: "Roadmap", owner: "acme" };

/**
 * The API with one signed-in person (githubId 7). readProject answers the summary read the notices list makes. The
 * full project read (getProject) must never be made by the list, so it is a bare mock the tests check.
 */
async function setup(readProject: (id: string) => Promise<unknown> = async (id) => ({ ...roadmap, id })) {
  const store = new MemoryStore();
  // The store writes a notice only for a GitHub user it knows (the foreign key), so the two linking people are users.
  for (const githubId of [7, 8]) await store.upsertUser({ githubId, login: `linker-${githubId}`, tokens: NO_TOKENS });
  const getProjectSummary = vi.fn(async (id: string) => readProject(id));
  const getProject = vi.fn();
  const acting = { projects: { getProjectSummary, getProject } } as unknown as ActingGateways;
  const forUser = vi.fn(async (_githubId: number) => acting);
  const app = await buildApp({
    store,
    github: createFakeGitHubPort({ forUser }),
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
    // Each test calls several routes; the per-user limiter must not turn an answer into a 429.
    apiLimits: { mutationsPerMinute: 10_000, readsPerMinute: 10_000 },
  });
  const cookies = { op_sid: app.signCookie(await store.createSession(7, 60_000)) };
  return { app, store, cookies, forUser, getProjectSummary, getProject };
}

describe("owner notices API", () => {
  it("answers 401 without a session for both the list and the dismiss", async () => {
    const { app } = await setup();
    expect((await app.inject({ method: "GET", url: "/api/me/notices" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/me/notices/dismiss", headers: json, payload: "{}" })).statusCode).toBe(401);
  });

  it("lists only the caller's notices, with the project's owner and number as the caller reads them, and never sends the subject id or the title", async () => {
    const { app, store, cookies, getProjectSummary, getProject, forUser } = await setup();
    await store.addOwnerNotice({ githubId: 7, kind: "discord-unmapped", subjectId: "chan-secret-1", projectNodeId: "P1", now: 1000 });
    await store.addOwnerNotice({ githubId: 8, kind: "chat-titles-off", subjectId: "chat-other-9", projectNodeId: "P1", now: 2000 });
    const res = await app.inject({ method: "GET", url: "/api/me/notices", cookies });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      notices: [{ id: expect.any(Number), kind: "discord-unmapped", createdAt: 1000, project: { owner: "acme", number: 3 } }],
    });
    expect(res.body).not.toContain("chan-secret-1");
    expect(res.body).not.toContain("subjectId");
    expect(res.body).not.toContain("Roadmap");
    expect(forUser).toHaveBeenCalledWith(7);
    expect(getProjectSummary).toHaveBeenCalledWith("P1");
    expect(getProject).not.toHaveBeenCalled();
  });

  it("still shows a notice whose project the caller cannot read, with project null", async () => {
    const { app, store, cookies } = await setup(async () => {
      throw new NotFoundError("Project P1");
    });
    await store.addOwnerNotice({ githubId: 7, kind: "chat-titles-off", subjectId: "chat-1", projectNodeId: "P1", now: 1000 });
    const res = await app.inject({ method: "GET", url: "/api/me/notices", cookies });
    expect(res.json()).toEqual({ notices: [{ id: expect.any(Number), kind: "chat-titles-off", createdAt: 1000, project: null }] });
  });

  it("reads each project once, and resolves only the newest ten notices", async () => {
    const { app, store, cookies, getProjectSummary } = await setup();
    for (let i = 0; i < 12; i++) {
      await store.addOwnerNotice({ githubId: 7, kind: "discord-titles-off", subjectId: `c${i}`, projectNodeId: "P1", now: 1000 + i });
    }
    const res = await app.inject({ method: "GET", url: "/api/me/notices", cookies });
    const notices = (res.json() as { notices: { project: unknown }[] }).notices;
    expect(notices).toHaveLength(12);
    expect(notices.slice(0, 10).every((n) => n.project !== null)).toBe(true);
    expect(notices.slice(10).every((n) => n.project === null)).toBe(true);
    expect(getProjectSummary).toHaveBeenCalledTimes(1);
  });

  it("reads nothing from GitHub when the caller has no notices", async () => {
    const { app, cookies, forUser } = await setup();
    const res = await app.inject({ method: "GET", url: "/api/me/notices", cookies });
    expect(res.json()).toEqual({ notices: [] });
    expect(forUser).not.toHaveBeenCalled();
  });

  it("dismiss clears the caller's notices and pending flags, and keeps other people's", async () => {
    const { app, store, cookies } = await setup();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 7 });
    await store.setChannelFlags({ kind: "discord", id: "c1", titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
    await store.setChatChannel({ id: "chat-7", platform: "slack", projectNodeId: "P1", owner: "acme", installationId: 1, webhookUrlSealed: "sealed", linkedBy: 7, createdAt: 1 });
    await store.setChannelFlags({ kind: "chat", id: "chat-7", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 8 });
    await store.setChannelFlags({ kind: "discord", id: "c2", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    await store.addOwnerNotice({ githubId: 7, kind: "discord-titles-off", subjectId: "c1", projectNodeId: "P1", now: 1 });
    await store.addOwnerNotice({ githubId: 8, kind: "discord-titles-off", subjectId: "c2", projectNodeId: "P1", now: 2 });

    const res = await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload: "{}" });
    expect(res.statusCode).toBe(204);
    // titlesDisabled and failureCount are kept; only the pending notice flag goes.
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 2, ownerNoticePending: false });
    expect(await store.getChannelFlags("chat", "chat-7")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: false });
    expect(await store.getChannelFlags("discord", "c2")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    expect(await store.ownerNoticesFor(7)).toEqual([]);
    expect((await store.ownerNoticesFor(8)).map((n) => n.subjectId)).toEqual(["c2"]);
    expect((await app.inject({ method: "GET", url: "/api/me/notices", cookies })).json()).toEqual({ notices: [] });
  });

  /**
   * Person 7 holds mappings c1, chat-7 and c3 (each with a pending flag) and one notice about each. Person 8 holds c2.
   * Each notice is about its own mapping.
   */
  async function withNotices() {
    const fixture = await setup();
    const { store } = fixture;
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 7 });
    await store.setChannelFlags({ kind: "discord", id: "c1", titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
    await store.setChatChannel({ id: "chat-7", platform: "slack", projectNodeId: "P1", owner: "acme", installationId: 1, webhookUrlSealed: "sealed", linkedBy: 7, createdAt: 1 });
    await store.setChannelFlags({ kind: "chat", id: "chat-7", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    await store.setChannelProject({ channelId: "c3", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 7 });
    await store.setChannelFlags({ kind: "discord", id: "c3", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 8 });
    await store.setChannelFlags({ kind: "discord", id: "c2", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    await store.addOwnerNotice({ githubId: 7, kind: "discord-titles-off", subjectId: "c1", projectNodeId: "P1", now: 1 });
    await store.addOwnerNotice({ githubId: 7, kind: "chat-titles-off", subjectId: "chat-7", projectNodeId: "P1", now: 2 });
    await store.addOwnerNotice({ githubId: 7, kind: "discord-unmapped", subjectId: "c3", projectNodeId: "P1", now: 3 });
    return fixture;
  }

  /** The id of person 7's notice about one subject. */
  async function noticeIdFor(store: MemoryStore, subjectId: string) {
    const notice = (await store.ownerNoticesFor(7)).find((n) => n.subjectId === subjectId);
    if (!notice) throw new Error(`no notice for ${subjectId}`);
    return notice.id;
  }

  it("with ids, dismisses only the named notices and clears the pending flag only on their own mappings", async () => {
    const { app, store, cookies } = await withNotices();
    const payload = JSON.stringify({ ids: [await noticeIdFor(store, "c1"), await noticeIdFor(store, "chat-7")] });
    const res = await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload });
    expect(res.statusCode).toBe(204);
    // The named mappings keep their titles and failure count; only the pending flag goes.
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 2, ownerNoticePending: false });
    expect(await store.getChannelFlags("chat", "chat-7")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: false });
    // The mapping whose notice was not named keeps its flag, and so does the other person's mapping.
    expect(await store.getChannelFlags("discord", "c3")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    expect(await store.getChannelFlags("discord", "c2")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
  });

  it("a notice the person did not name is still listed afterwards", async () => {
    const { app, store, cookies } = await withNotices();
    const payload = JSON.stringify({ ids: [await noticeIdFor(store, "c1")] });
    expect((await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload })).statusCode).toBe(204);
    // Newest first: the unmapped notice of c3 and the chat notice were not named, so both are still listed.
    const list = await app.inject({ method: "GET", url: "/api/me/notices", cookies });
    expect((list.json() as { notices: { kind: string }[] }).notices.map((n) => n.kind)).toEqual(["discord-unmapped", "chat-titles-off"]);
  });

  it("does not change a mapping that someone else linked, even when the caller holds a notice about it", async () => {
    const { app, store, cookies } = await setup();
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 8 });
    await store.setChannelFlags({ kind: "discord", id: "c2", titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    await store.addOwnerNotice({ githubId: 7, kind: "discord-titles-off", subjectId: "c2", projectNodeId: "P1", now: 1 });
    const payload = JSON.stringify({ ids: [await noticeIdFor(store, "c2")] });
    expect((await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload })).statusCode).toBe(204);
    expect(await store.ownerNoticesFor(7)).toEqual([]);
    expect(await store.getChannelFlags("discord", "c2")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
  });

  it("an empty id list names no notice, so it dismisses nothing", async () => {
    const { app, store, cookies } = await withNotices();
    const res = await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload: '{"ids":[]}' });
    expect(res.statusCode).toBe(204);
    expect(await store.ownerNoticesFor(7)).toHaveLength(3);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
  });

  it("without ids, a notice written while the dismiss runs is still listed, because the notices are deleted first (R5-dismiss)", async () => {
    const { app, store, cookies } = await withNotices();
    const listAll = store.listAllMappings.bind(store);
    // Runs after the person's notices are deleted and before their flags are cleared: the step the old order ran first.
    vi.spyOn(store, "listAllMappings").mockImplementationOnce(async () => {
      await store.addOwnerNotice({ githubId: 7, kind: "discord-titles-off", subjectId: "c9", projectNodeId: "P1", now: 9 });
      return listAll();
    });
    const res = await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload: "{}" });
    expect(res.statusCode).toBe(204);
    expect((await store.ownerNoticesFor(7)).map((n) => n.subjectId)).toEqual(["c9"]);
  });

  it("clears only the pending flag, so a failure count written while the dismiss runs is kept (R5-dismiss)", async () => {
    const { app, store, cookies } = await withNotices();
    const getFlags = store.getChannelFlags.bind(store);
    vi.spyOn(store, "getChannelFlags").mockImplementation(async (kind, id) => {
      const flags = await getFlags(kind, id);
      // A failed send counts up after the read above and before the flag is cleared.
      if (kind === "discord" && id === "c1") await store.setChannelFailureCount("discord", "c1", 5);
      return flags;
    });
    const writeFlags = vi.spyOn(store, "setChannelFlags");
    const res = await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload: "{}" });
    expect(res.statusCode).toBe(204);
    expect(writeFlags).not.toHaveBeenCalled();
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 5, ownerNoticePending: false });
  });

  it("answers 400 for ids that are not a list of at most 50 integers, and dismisses nothing", async () => {
    const { app, store, cookies } = await withNotices();
    const refused = [
      '{"ids":"1"}',
      '{"ids":null}',
      '{"ids":[1.5]}',
      '{"ids":[1,"2"]}',
      JSON.stringify({ ids: Array.from({ length: 51 }, () => 1) }),
      "[1]",
      '"1"',
      "null",
    ];
    for (const payload of refused) {
      const res = await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload });
      expect(res.statusCode, payload).toBe(400);
      expect(res.json()).toEqual({ error: "Send the notice ids as numbers" });
    }
    expect(await store.ownerNoticesFor(7)).toHaveLength(3);
    // The limit is 50 ids, so a list of exactly 50 is accepted.
    const atLimit = JSON.stringify({ ids: Array.from({ length: 50 }, () => -1) });
    expect((await app.inject({ method: "POST", url: "/api/me/notices/dismiss", cookies, headers: json, payload: atLimit })).statusCode).toBe(204);
  });
});
