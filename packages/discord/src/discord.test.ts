// The original nine Discord tests, adapted to the router and the factory-built gateways (DESIGN.md 3.9).
import type { ActingGateways } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetChoiceCache } from "./handlers";
import { handleInteraction, type DiscordDeps, type Interaction } from "./interactions";
import { discordNotifier } from "./notifier";
import { createDraftStore } from "./draft-store";
import { button, customIds, gateways, HEAD, memoryDeps, modal, pullDetail } from "./test-fixtures";
import { draftItem, fakeActing, issueItem } from "./test-support";

beforeEach(() => resetChoiceCache());

async function setup({ linked = true, mapped = true, gw = fakeActing() } = {}) {
  const store = new MemoryStore();
  if (linked) await store.linkDiscord("d1", 7);
  if (mapped) await store.setChannelProject({ channelId: "c1", guildId: "g1", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
  const deps: DiscordDeps = {
    store,
    forUser: vi.fn(async () => gw as unknown as ActingGateways),
    installationIdForOwner: vi.fn(async () => 99),
    viewerCanRead: vi.fn(async () => true),
    publicUrl: "https://op.example",
    now: () => 1_000,
    drafts: createDraftStore(() => 1_000),
  };
  const run = (command: string, options: Record<string, string | number | boolean | undefined> = {}, subcommand: string | null = null, manage = true) =>
    handleInteraction(deps, {
      kind: "command",
      command,
      subcommand,
      options,
      channelId: "c1",
      guildId: "g1",
      userId: "d1",
      memberCanManageChannels: manage,
    } satisfies Interaction);
  return { store, gw, deps, run };
}

const text = (r: { type: string } & Record<string, unknown>) => String(r.content ?? "");

describe("discord handlers", () => {
  it("/link issues a single-use code URL privately", async () => {
    const { run, store } = await setup({ linked: false });
    const r = await run("link");
    expect(r).toMatchObject({ type: "message", ephemeral: true });
    const code = decodeURIComponent(/link=([^\s]+)/.exec(text(r))![1]!);
    expect(await store.consumeLinkCode(code)).toBe("d1");
  });

  it("requires a linked GitHub account before acting", async () => {
    const { run } = await setup({ linked: false });
    const r = await run("draft", { title: "x" });
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringContaining("/link") });
  });

  it("requires the channel to be mapped", async () => {
    const { run } = await setup({ mapped: false });
    expect(text(await run("board"))).toMatch(/project use/);
  });

  it("/project use maps the channel after reading the project as the user", async () => {
    const { run, store, gw } = await setup({ mapped: false });
    const r = await run("project", { owner: "o", number: 1 }, "use");
    expect(gw.projects.findProjectId).toHaveBeenCalledWith("o", 1);
    expect(text(r)).toContain("Roadmap");
    expect(await store.getChannelProject("c1")).toMatchObject({ projectId: "P1", installationId: 99, linkedBy: 7 });
  });

  it("/draft creates a draft in the channel's project", async () => {
    const { run, gw } = await setup();
    const r = await run("draft", { title: "New idea", body: "why" });
    expect(gw.projects.createDraft).toHaveBeenCalledWith("P1", "New idea", "why");
    expect(text(r)).toContain("New idea");
  });

  it("/board groups items by status", async () => {
    const { run } = await setup();
    const r = await run("board");
    expect(text(r)).toContain("__No status__ (2)");
    expect(text(r)).toContain("__Todo__ (0)");
    expect(text(r)).toContain("📝 Write docs");
  });

  it("/promote autocompletes drafts and converts", async () => {
    const { run, deps, gw } = await setup({ gw: fakeActing({ item: draftItem("I1", "Write docs") }) });
    await run("board");
    const choices = await handleInteraction(deps, {
      kind: "autocomplete",
      command: "promote",
      focused: "item",
      options: { item: "ship" },
      channelId: "c1",
      userId: "d1",
    });
    expect(choices).toEqual({ type: "choices", choices: [{ name: "Ship bot", value: "I2" }] });
    // o/r is public, so the conversion waits for the confirmation (rule 6, D37).
    const confirm = await run("promote", { item: "I1", repo: "o/r" });
    expect(gw.projects.promoteDraft).not.toHaveBeenCalled();
    const [id] = customIds(confirm as never);
    const r = await handleInteraction(deps, button(id!));
    expect(gw.projects.promoteDraft).toHaveBeenCalledWith("I1", "o/r");
    expect(text(r)).toContain("o/r#4");
  });
});

describe("discordNotifier", () => {
  const event = (over: Partial<JobEvent> = {}): JobEvent => ({
    deliveryId: "d",
    kind: "projects_v2_item.edited",
    subject: "project_item",
    action: "edited",
    installationId: 99,
    owner: "o",
    nodeId: "PVTI_1",
    projectNodeId: "P1",
    contentNodeId: "I_1",
    repositoryNodeId: null,
    headSha: null,
    ...over,
  });

  it("posts to every channel tracking the project, without naming the actor", async () => {
    const store = new MemoryStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 });
    const send = vi.fn(async () => {});
    const gw = fakeActing({ item: issueItem("PVTI_1", "o/r", 4, "Write docs"), visibility: "PUBLIC" });
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    await discordNotifier({ store, send, forUser: async () => gw as unknown as ActingGateways, log, now: () => 0 }).handle(event());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith("c1", "Someone updated 🟢 [o/r#4](<https://github.com/o/r/issues/4>) Write docs → **Todo**");
  });

  it("ignores other projects and non-item events", async () => {
    const store = new MemoryStore();
    const send = vi.fn(async () => {});
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const n = discordNotifier({ store, send, forUser: async () => fakeActing() as unknown as ActingGateways, log, now: () => 0 });
    await n.handle(event({ projectNodeId: "P2" }));
    await n.handle(event({ subject: "issue", kind: "issues.closed" }));
    expect(send).not.toHaveBeenCalled();
  });
});

// DESIGN.md 3.9 additions to this file.
describe("discord Wave 2 flows", () => {
  it("/project use without Manage Channels is refused and maps nothing", async () => {
    const { run, store, gw } = await setup({ mapped: false });
    const r = await run("project", { owner: "o", number: 1 }, "use", false);
    expect(text(r)).toContain("Manage Channels");
    expect(gw.projects.findProjectId).not.toHaveBeenCalled();
    expect(await store.getChannelProject("c1")).toBeNull();
  });

  it("/unlink removes the link and disables the person's schedules with a reason", async () => {
    const { run, store } = await setup();
    await store.upsertSchedule({ id: "standup:c1", channelId: "c1", kind: "standup", localTime: "09:00", timezone: "UTC", createdBy: 7, enabled: true, nextRunAt: 5_000, lastRunAt: null });
    const reply = text(await run("unlink"));
    expect(reply).toContain("Unlinked");
    // The repository mappings go too, so the reply names both kinds and both commands (R3-discord-unlink).
    expect(reply).toContain("Each project and repository mapping you made is removed");
    expect(reply).toContain("/project use or /repo use again");
    expect(await store.githubIdForDiscord("d1")).toBeNull();
    expect((await store.schedulesForChannel("c1"))[0]).toMatchObject({ enabled: false, disabledReason: expect.any(String) });
  });

  it("/unlink removes the person's project mapping, and the channel needs /project use again", async () => {
    const { run, store } = await setup();
    await run("unlink");
    expect(await store.getChannelProject("c1")).toBeNull();
    await store.linkDiscord("d1", 7);
    await run("project", { owner: "o", number: 1 }, "use");
    expect(await store.getChannelProject("c1")).not.toBeNull();
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
  });

  const menu = (userId = "d1"): Interaction => ({
    kind: "message_command",
    command: "Start a discussion from this",
    targetMessageId: "m9",
    targetContent: "Let's discuss",
    targetUrl: "https://discord.com/channels/g1/c1/m9",
    channelId: "c1",
    guildId: "g1",
    userId,
    targetAuthorId: userId,
  });

  it("the context menu without a repository mapping is refused", async () => {
    const { deps } = await memoryDeps({ mapRepo: false });
    const r = await handleInteraction(deps, menu());
    expect(r).toMatchObject({ type: "message", ephemeral: true, content: expect.stringContaining("isn't connected to a repository") });
  });

  it("a public repository shows the VisibilityWarning text in the confirmation", async () => {
    const { deps } = await memoryDeps();
    const m = await handleInteraction(deps, menu());
    const c = await handleInteraction(deps, modal((m as { customId: string }).customId, { title: "Let's discuss" }));
    expect(text(c)).toContain("⚠️ **o/r is public.**");
    expect(text(c)).toContain("visible to anyone on the internet");
  });

  it("a merge with a failing gate is refused", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ pr: pullDetail({ checks: { headOid: HEAD, checks: [] } }) }) });
    const r = await handleInteraction(deps, button(`pm|PR_1|${HEAD}`));
    expect(text(r)).toContain("Required checks not passing: ci");
    expect(gw.pulls.merge).not.toHaveBeenCalled();
    const forced = await handleInteraction(deps, button(`pmc|PR_1|${HEAD}|S|P`));
    expect(text(forced)).toContain("cannot be merged");
    expect(gw.pulls.merge).not.toHaveBeenCalled();
  });

  it("a poll vote updates the message with new counts", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button("pvc|R_1|3|OPT_1|P"));
    expect(gw.discussions.vote).toHaveBeenCalledWith("OPT_1");
    expect(r).toMatchObject({ type: "update" });
    expect(text(r)).toContain("Monday: 3 (75%)");
  });
});
