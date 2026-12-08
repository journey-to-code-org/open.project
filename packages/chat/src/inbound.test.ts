import { NotFoundError, type ActingGateways, type Project } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { boardText, escapeChat, handleInbound, parseProjectRef, type InboundCommand } from "./inbound";
import { isTeamsSecurityToken, teamsSignature, verifyTeamsSignature } from "./teams-signature";

const project = (over: Partial<Project> = {}): Project =>
  ({
    id: "PVT_1",
    number: 3,
    title: "Secret roadmap",
    url: "https://github.com/orgs/acme/projects/3",
    closed: false,
    public: false,
    owner: "acme",
    status: { id: "F", options: [{ id: "todo", name: "Todo" }] },
    fields: [],
    items: [
      { id: "I1", status: { id: "todo", name: "Todo" }, assignees: [], fields: [], content: { type: "DRAFT_ISSUE", id: "D1", title: "Plan <launch>", body: "" } },
      { id: "I2", status: null, assignees: [], fields: [], content: { type: "ISSUE", id: "IS", number: 9, title: "Fix *menu*", url: "u", state: "OPEN", repository: "acme/web" } },
    ],
    ...over,
  }) as Project;

async function setup(o: { linked?: boolean; mapped?: boolean; project?: Project } = {}) {
  const store = new MemoryStore();
  await store.upsertUser({ githubId: 7, login: "mikey", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  if (o.linked !== false) {
    await store.linkChatIdentity("slack", "T1:U1", 7);
    await store.linkChatIdentity("teams", "TEN:A1", 7);
  }
  if (o.mapped !== false) {
    await store.setChatInboundChannel({ platform: "slack", workspaceId: "T1", channelId: "C1", projectNodeId: "PVT_1", owner: "acme", linkedBy: 7 });
    await store.setChatInboundChannel({ platform: "teams", workspaceId: "TEN", channelId: "19:x", projectNodeId: "PVT_1", owner: "acme", linkedBy: 7 });
  }
  const p = o.project ?? project();
  const projects = {
    findProject: vi.fn(async (owner: string, number: number) => {
      if (owner !== "acme" || number !== 3) throw new NotFoundError("Project");
      return { id: "PVT_1", number: 3, title: p.title, url: p.url, closed: false, owner: "acme" };
    }),
    getProject: vi.fn(async () => p),
    isPublic: vi.fn(async () => p.public),
    createDraft: vi.fn(async () => ({})),
  };
  const forUser = vi.fn(async () => ({ projects }) as unknown as ActingGateways);
  const deps = { store, forUser, webUrl: "https://op.example" };
  const slack = (text: string): InboundCommand => ({ platform: "slack", workspaceId: "T1", channelId: "C1", userId: "U1", text });
  const teams = (text: string): InboundCommand => ({ platform: "teams", workspaceId: "TEN", channelId: "19:x", userId: "A1", text });
  return { store, projects, forUser, deps, slack, teams };
}

describe("parseProjectRef", () => {
  it("reads owner and number in the usual shapes", () => {
    expect(parseProjectRef("acme 3")).toEqual({ owner: "acme", number: 3 });
    expect(parseProjectRef("acme/3")).toEqual({ owner: "acme", number: 3 });
    expect(parseProjectRef("acme #3")).toEqual({ owner: "acme", number: 3 });
    expect(parseProjectRef("https://github.com/orgs/acme/projects/3/views/1")).toEqual({ owner: "acme", number: 3 });
    expect(parseProjectRef("<https://github.com/users/mikey/projects/12>")).toEqual({ owner: "mikey", number: 12 });
    expect(parseProjectRef("acme")).toBeNull();
    expect(parseProjectRef("https://evil.example/orgs/acme/projects/3")).toBeNull();
  });
});

describe("escapeChat", () => {
  it("stops mentions, links and markup", () => {
    expect(escapeChat("slack", "<!channel> & @here")).toBe("&lt;!channel&gt; &amp; @​here");
    expect(escapeChat("teams", "**bold** [x](y)")).toBe("\\*\\*bold\\*\\* \\[x\\]\\(y\\)");
  });
});

describe("linking", () => {
  it("links the chat user who sends a valid code to the person who made it, once", async () => {
    const { deps, store, slack } = await setup({ linked: false });
    const code = await store.createChatLinkCode(7, 60_000);
    const r = await handleInbound(deps, slack(`link ${code}`));
    expect(r).toEqual({ text: "Linked to GitHub @mikey. Commands from this account now act as that GitHub account.", private: true });
    expect(await store.githubIdForChatIdentity("slack", "T1:U1")).toBe(7);
    // Spent: someone else in the channel who copies it gets nothing.
    const again = await handleInbound(deps, { ...slack(`link ${code}`), userId: "U2" });
    expect(again.text).toMatch(/not valid/);
    expect(await store.githubIdForChatIdentity("slack", "T1:U2")).toBeNull();
  });

  it("refuses commands that act on GitHub until linked, and unlinks", async () => {
    const { deps, slack, forUser } = await setup({ linked: false });
    expect((await handleInbound(deps, slack("board"))).text).toMatch(/Link your GitHub account first/);
    expect(forUser).not.toHaveBeenCalled();
    const linked = await setup();
    await handleInbound(linked.deps, linked.slack("unlink"));
    expect(await linked.store.githubIdForChatIdentity("slack", "T1:U1")).toBeNull();
    expect(await linked.store.getChatInboundChannel("slack", "T1", "C1")).toBeNull();
  });
});

describe("commands", () => {
  it("points the channel at a project the person can read, without repeating its title", async () => {
    const { deps, slack, store } = await setup({ mapped: false });
    const r = await handleInbound(deps, slack("use https://github.com/orgs/acme/projects/3"));
    expect(r).toEqual({ text: "This channel now works on acme's project #3.", private: false });
    expect(await store.getChatInboundChannel("slack", "T1", "C1")).toMatchObject({ projectNodeId: "PVT_1", linkedBy: 7 });
    expect((await handleInbound(deps, slack("use acme 4"))).text).toMatch(/did not find/);
  });

  it("shows the board with titles privately on Slack, and only counts in a Teams channel for a private project", async () => {
    const { deps, slack, teams } = await setup();
    const s = await handleInbound(deps, slack("board"));
    expect(s.private).toBe(true);
    // Slack gets the interactive board (slack-actions.ts): blocks, with a short text fallback.
    const blocks = JSON.stringify(s.blocks);
    expect(blocks).toContain("<https://github.com/orgs/acme/projects/3|Secret roadmap>");
    expect(blocks).toContain("_draft_ Plan &lt;launch&gt;");
    expect(s.text).toContain("Secret roadmap");
    const t = await handleInbound(deps, teams("board"));
    expect(t.text).not.toContain("Secret roadmap");
    expect(t.text).not.toContain("Plan");
    expect(t.text).toContain("Todo: 1");
    expect(t.text).toContain("Titles are not shown");
  });

  it("shows titles in a Teams channel when the project itself is public", async () => {
    const { deps, teams } = await setup({ project: project({ public: true }) });
    const t = await handleInbound(deps, teams("board"));
    expect(t.text).toContain("Secret roadmap");
    expect(t.text).toContain("Fix \\*menu\\*");
  });

  it("adds a draft as the linked person, and asks for --public on a public project", async () => {
    const { deps, slack, projects } = await setup();
    expect(await handleInbound(deps, slack("draft Ship the bot"))).toEqual({ text: "Draft added: Ship the bot", private: false });
    expect(projects.createDraft).toHaveBeenCalledWith("PVT_1", "Ship the bot");

    const pub = await setup({ project: project({ public: true }) });
    expect((await handleInbound(pub.deps, pub.slack("draft Ship it"))).text).toMatch(/draft --public Ship it/);
    expect(pub.projects.createDraft).not.toHaveBeenCalled();
    await handleInbound(pub.deps, pub.slack("draft --public Ship it"));
    expect(pub.projects.createDraft).toHaveBeenCalledWith("PVT_1", "Ship it");
  });

  it("answers help, whoami and unknown commands privately, and needs a mapped channel for board and draft", async () => {
    const { deps, slack } = await setup({ mapped: false });
    expect((await handleInbound(deps, slack(""))).text).toContain("/openproject link CODE");
    expect((await handleInbound(deps, slack("whoami"))).text).toBe("Linked to GitHub @mikey. This channel is not pointed at a project.");
    expect((await handleInbound(deps, slack("dance"))).text).toMatch(/^Unknown command "dance"/);
    expect((await handleInbound(deps, slack("draft x"))).text).toMatch(/not pointed at a project/);
  });

  it("turns an expired GitHub sign-in into a message, and rethrows anything else", async () => {
    const { deps, slack, projects } = await setup();
    projects.getProject.mockRejectedValueOnce(Object.assign(new Error("expired"), { name: "ReauthRequired" }));
    expect((await handleInbound(deps, slack("board"))).text).toMatch(/sign-in for open.project has expired/);
    projects.getProject.mockRejectedValueOnce(new Error("boom"));
    await expect(handleInbound(deps, slack("board"))).rejects.toThrow("boom");
  });
});

describe("boardText", () => {
  it("caps long replies", () => {
    const many = project({
      items: Array.from({ length: 300 }, (_, i) => ({ id: `I${i}`, status: { id: "todo", name: "Todo" }, assignees: [], fields: [], content: { type: "DRAFT_ISSUE", id: `D${i}`, title: "x".repeat(120), body: "" } })) as Project["items"],
    });
    expect(boardText("slack", many, true).length).toBeLessThanOrEqual(3500);
  });
});

describe("Teams signatures", () => {
  const token = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
  it("accepts the right HMAC and refuses tampering, other tokens and bad headers", () => {
    const body = JSON.stringify({ type: "message", text: "<at>open.project</at> board" });
    const sig = teamsSignature(token, body);
    expect(verifyTeamsSignature({ securityToken: token, rawBody: body, authorization: `HMAC ${sig}` })).toBe(true);
    expect(verifyTeamsSignature({ securityToken: token, rawBody: body + " ", authorization: `HMAC ${sig}` })).toBe(false);
    expect(verifyTeamsSignature({ securityToken: Buffer.from("x".repeat(32)).toString("base64"), rawBody: body, authorization: `HMAC ${sig}` })).toBe(false);
    expect(verifyTeamsSignature({ securityToken: token, rawBody: body, authorization: sig })).toBe(false);
    expect(verifyTeamsSignature({ securityToken: token, rawBody: body, authorization: undefined })).toBe(false);
    expect(verifyTeamsSignature({ securityToken: "", rawBody: body, authorization: `HMAC ${sig}` })).toBe(false);
  });

  it("knows a security token's shape", () => {
    expect(isTeamsSecurityToken(token)).toBe(true);
    expect(isTeamsSecurityToken("short")).toBe(false);
    expect(isTeamsSecurityToken("not base64!")).toBe(false);
  });
});
