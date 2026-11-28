import type { ProjectGateway } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import type { DomainEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { createHandlers, discordNotifier, type CommandContext } from "./index";

const draft = (id: string, title: string) => ({ id, status: null, content: { type: "DRAFT_ISSUE" as const, id: `DI${id}`, title, body: "" } });

function fakeGateway(): ProjectGateway {
  return {
    findProjectId: vi.fn(async () => "P1"),
    getProject: vi.fn(async () => ({
      id: "P1",
      number: 1,
      title: "Roadmap",
      url: "https://github.com/orgs/o/projects/1",
      closed: false,
      owner: "o",
      status: { id: "F", options: [{ id: "todo", name: "Todo" }] },
      items: [draft("I1", "Write docs"), draft("I2", "Ship bot")],
    })),
    createDraft: vi.fn(async (_p: string, title: string) => draft("I3", title)),
    promoteDraft: vi.fn(async () => ({
      id: "I1",
      status: null,
      content: { type: "ISSUE" as const, id: "IS", number: 4, title: "Write docs", url: "u", state: "OPEN", repository: "o/r" },
    })),
    getItem: vi.fn(async () => ({ ...draft("I1", "Write docs"), status: { id: "todo", name: "Todo" }, project: { id: "P1", title: "Roadmap", url: "u" } })),
  } as unknown as ProjectGateway;
}

async function setup({ linked = true, mapped = true } = {}) {
  const store = new MemoryStore();
  const gw = fakeGateway();
  if (linked) await store.linkDiscord("d1", 7);
  if (mapped) await store.setChannelProject({ channelId: "c1", guildId: "g1", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
  const h = createHandlers({
    store,
    gatewayForGithubUser: vi.fn(async () => gw),
    installationIdForOwner: vi.fn(async () => 99),
    publicUrl: "https://op.example",
  });
  const ctx = (command: string, options: CommandContext["options"] = {}, subcommand: string | null = null): CommandContext => ({
    discordUserId: "d1",
    channelId: "c1",
    guildId: "g1",
    command,
    subcommand,
    options,
  });
  return { store, gw, h, ctx };
}

describe("discord handlers", () => {
  it("/link issues a single-use code URL privately", async () => {
    const { h, ctx, store } = await setup({ linked: false });
    const r = await h.handle(ctx("link"));
    expect(r.ephemeral).toBe(true);
    const code = decodeURIComponent(/link=([^\s]+)/.exec(r.content)![1]!);
    expect(await store.consumeLinkCode(code)).toBe("d1");
  });

  it("requires a linked GitHub account before acting", async () => {
    const { h, ctx } = await setup({ linked: false });
    const r = await h.handle(ctx("draft", { title: "x" }));
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringContaining("/link") });
  });

  it("requires the channel to be mapped", async () => {
    const { h, ctx } = await setup({ mapped: false });
    expect((await h.handle(ctx("board"))).content).toMatch(/project use/);
  });

  it("/project use maps the channel after reading the project as the user", async () => {
    const { h, ctx, store, gw } = await setup({ mapped: false });
    const r = await h.handle(ctx("project", { owner: "o", number: 1 }, "use"));
    expect(gw.findProjectId).toHaveBeenCalledWith("o", 1);
    expect(r.content).toContain("Roadmap");
    expect(await store.getChannelProject("c1")).toMatchObject({ projectId: "P1", installationId: 99, linkedBy: 7 });
  });

  it("/draft creates a draft in the channel's project", async () => {
    const { h, ctx, gw } = await setup();
    const r = await h.handle(ctx("draft", { title: "New idea", body: "why" }));
    expect(gw.createDraft).toHaveBeenCalledWith("P1", "New idea", "why");
    expect(r.content).toContain("New idea");
  });

  it("/board groups items by status", async () => {
    const { h, ctx } = await setup();
    const r = await h.handle(ctx("board"));
    expect(r.content).toContain("__No status__ (2)");
    expect(r.content).toContain("__Todo__ (0)");
    expect(r.content).toContain("📝 Write docs");
  });

  it("/promote autocompletes drafts and converts", async () => {
    const { h, ctx, gw } = await setup();
    const choices = await h.autocomplete(ctx("promote", { item: "ship" }), "item");
    expect(choices).toEqual([{ name: "Ship bot", value: "I2" }]);
    const r = await h.handle(ctx("promote", { item: "I1", repo: "o/r" }));
    expect(gw.promoteDraft).toHaveBeenCalledWith("I1", "o/r");
    expect(r.content).toContain("o/r#4");
  });
});

describe("discordNotifier", () => {
  const event = (over: Partial<DomainEvent> = {}): DomainEvent => ({
    deliveryId: "d",
    kind: "project_item.edited",
    subject: "project_item",
    action: "edited",
    installationId: 99,
    owner: "o",
    actor: { login: "mikey", isBot: false },
    nodeId: "I1",
    projectNodeId: "P1",
    contentNodeId: "DI1",
    repository: null,
    title: null,
    url: null,
    number: null,
    ...over,
  });

  it("posts to every channel tracking the project", async () => {
    const store = new MemoryStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
    const send = vi.fn(async () => {});
    const gw = fakeGateway();
    await discordNotifier({ store, send, gatewayForInstallation: async () => gw }).handle(event());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith("c1", "**mikey** updated 📝 Write docs → **Todo**");
  });

  it("ignores other projects and non-item events", async () => {
    const store = new MemoryStore();
    const send = vi.fn(async () => {});
    const n = discordNotifier({ store, send, gatewayForInstallation: async () => fakeGateway() });
    await n.handle(event({ projectNodeId: "P2" }));
    await n.handle(event({ subject: "issue", kind: "issue.closed" }));
    expect(send).not.toHaveBeenCalled();
  });
});
