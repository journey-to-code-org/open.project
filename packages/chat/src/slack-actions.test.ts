import type { ActingGateways, Project, ProjectItem } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { boardBlocks, handleSlackAction, isSlackActionResponseUrl, parseSlackActionPayload, type SlackAction } from "./slack-actions";

const STATUS = { id: "F_S", options: [{ id: "o_todo", name: "Todo" }, { id: "o_done", name: "Done" }] };
const item = (id: string, title: string, statusId: string | null, type: "ISSUE" | "DRAFT_ISSUE" | "REDACTED" = "ISSUE"): ProjectItem => ({
  id,
  status: STATUS.options.find((o) => o.id === statusId) ?? null,
  content:
    type === "ISSUE"
      ? { type, id: `I_${id}`, number: 4, title, url: "u", state: "OPEN", repository: "acme/app" }
      : type === "DRAFT_ISSUE"
        ? { type, id: `D_${id}`, title, body: "" }
        : { type: "REDACTED" },
  assignees: [],
  fields: [],
});
const project = (items: ProjectItem[]): Project => ({ id: "PVT_1", number: 3, title: "Road <map>", url: "https://github.com/orgs/acme/projects/3", closed: false, public: false, owner: "acme", status: STATUS, fields: [], items });

describe("boardBlocks", () => {
  it("lists columns and cards, each card with a Move to menu on its current column, then Refresh and a link", () => {
    const m = boardBlocks(project([item("A", "Fix @channel menu", "o_todo"), item("B", "Idea", null, "DRAFT_ISSUE"), item("C", "Secret", "o_done", "REDACTED")]), "https://op.example");
    const headers = m.blocks.filter((b) => b.type === "header").map((b) => (b.text as { text: string }).text);
    expect(headers).toEqual(["No status (1)", "Todo (1)", "Done (1)"]);
    const a = m.blocks.find((b) => b.block_id === "item:A")!;
    expect((a.text as { text: string }).text).toBe("acme/app#4 Fix @​channel menu");
    expect(a.accessory).toMatchObject({ type: "static_select", action_id: "move", initial_option: { value: "o_todo" } });
    expect((m.blocks.find((b) => b.block_id === "item:B")!.accessory as Record<string, unknown>).initial_option).toBeUndefined();
    expect(m.blocks.find((b) => b.block_id === "item:C")!.accessory).toBeUndefined();
    expect((m.blocks[0]!.text as { text: string }).text).toBe("*<https://github.com/orgs/acme/projects/3|Road &lt;map&gt;>*");
    expect(m.blocks.at(-1)).toMatchObject({ type: "actions", elements: [{ action_id: "refresh" }, { action_id: "open", url: "https://op.example/#/projects/acme/3/board" }] });
  });

  it("stays within Slack's 50 blocks and says how many cards were left out", () => {
    const many = Array.from({ length: 80 }, (_, i) => item(`I${i}`, `Card ${i}`, i % 2 ? "o_todo" : "o_done"));
    const m = boardBlocks(project(many), "https://op.example");
    expect(m.blocks.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(m.blocks)).toMatch(/\d+ more cards not shown/);
  });
});

async function setup(o: { linked?: boolean; mapped?: boolean } = {}) {
  const store = new MemoryStore();
  await store.upsertUser({ githubId: 7, login: "mikey", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  if (o.linked !== false) await store.linkChatIdentity("slack", "T1:U1", 7);
  if (o.mapped !== false) await store.setChatInboundChannel({ platform: "slack", workspaceId: "T1", channelId: "C1", projectNodeId: "PVT_1", owner: "acme", linkedBy: 7 });
  let items = [item("A", "Fix menu", "o_todo"), item("B", "Docs", "o_done")];
  const projects = {
    getProject: vi.fn(async () => project(items)),
    setStatus: vi.fn(async (_p: string, itemId: string, _f: string, optionId: string) => {
      items = items.map((i) => (i.id === itemId ? { ...i, status: STATUS.options.find((x) => x.id === optionId)! } : i));
    }),
  };
  const deps = { store, forUser: vi.fn(async () => ({ projects }) as unknown as ActingGateways), webUrl: "https://op.example" };
  return { deps, projects };
}

const click = (over: Partial<SlackAction> = {}): SlackAction => ({ workspaceId: "T1", channelId: "C1", userId: "U1", actionId: "move", blockId: "item:A", value: "o_done", ...over });

describe("handleSlackAction", () => {
  it("moves a card as the linked person and replaces the board, saying what moved", async () => {
    const { deps, projects } = await setup();
    const r = await handleSlackAction(deps, click());
    expect(projects.setStatus).toHaveBeenCalledWith("PVT_1", "A", "F_S", "o_done");
    expect(deps.forUser).toHaveBeenCalledWith(7);
    expect(r && "replace" in r && JSON.stringify(r.replace.blocks)).toContain('Moved \\"Fix menu\\" to Done.');
  });

  it("refreshes the board", async () => {
    const { deps, projects } = await setup();
    expect(await handleSlackAction(deps, click({ actionId: "refresh", blockId: "board", value: null }))).toMatchObject({ replace: { text: expect.stringContaining("Road <map>") } });
    expect(projects.setStatus).not.toHaveBeenCalled();
  });

  it("refuses a card that isn't on this channel's project, and a column that isn't on the board", async () => {
    const { deps, projects } = await setup();
    expect(await handleSlackAction(deps, click({ blockId: "item:PVTI_elsewhere" }))).toEqual({ message: expect.stringMatching(/no longer on this channel's project/) });
    expect(await handleSlackAction(deps, click({ value: "o_gone" }))).toEqual({ message: expect.stringMatching(/no longer on the board/) });
    expect(await handleSlackAction(deps, click({ blockId: "nonsense" }))).toEqual({ message: expect.stringMatching(/didn't say which card/) });
    expect(projects.setStatus).not.toHaveBeenCalled();
  });

  it("asks an unlinked person to link first, and says when the channel lost its project", async () => {
    expect(await handleSlackAction((await setup({ linked: false })).deps, click())).toEqual({ message: expect.stringMatching(/Link your GitHub account first/) });
    expect(await handleSlackAction((await setup({ mapped: false })).deps, click())).toEqual({ message: expect.stringMatching(/not pointed at a project/) });
  });

  it("does nothing for the link button", async () => {
    const { deps } = await setup();
    expect(await handleSlackAction(deps, click({ actionId: "open" }))).toBeNull();
  });
});

describe("payload and response_url", () => {
  it("reads a block action, and nothing else", () => {
    const payload = {
      type: "block_actions",
      team: { id: "T1" },
      user: { id: "U1" },
      channel: { id: "C1" },
      response_url: "https://hooks.slack.com/actions/T1/123/abc",
      actions: [{ action_id: "move", block_id: "item:A", selected_option: { value: "o_done" } }],
    };
    expect(parseSlackActionPayload(payload)).toEqual({ workspaceId: "T1", channelId: "C1", userId: "U1", actionId: "move", blockId: "item:A", value: "o_done", responseUrl: "https://hooks.slack.com/actions/T1/123/abc" });
    expect(parseSlackActionPayload({ ...payload, type: "view_submission" })).toBeNull();
    expect(parseSlackActionPayload({ ...payload, actions: [] })).toBeNull();
    expect(parseSlackActionPayload(null)).toBeNull();
  });
  it("accepts only Slack's action response URLs", () => {
    expect(isSlackActionResponseUrl("https://hooks.slack.com/actions/T1/123/abcDEF")).toBe(true);
    for (const bad of ["https://hooks.slack.com/commands/T1/123/abc", "http://hooks.slack.com/actions/T1/1/a", "https://evil.example/actions/T1/1/a", "https://hooks.slack.com/actions/T1/1/a?x=1"]) {
      expect(isSlackActionResponseUrl(bad)).toBe(false);
    }
  });
});
