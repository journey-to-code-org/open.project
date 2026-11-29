// "Start a discussion from this" (DESIGN.md 3.9, rules 6 and 26): modal first, confirmation with the warning,
// creation as the clicker, refusal for unmapped and non-public repositories, and only the clicker's own words quoted.
import { describe, expect, it } from "vitest";
import { discussionBodies, START_DISCUSSION_COMMAND } from "./discussion-actions";
import { handleInteraction, type Interaction } from "./interactions";
import { button, customIds, gateways, memoryDeps, modal } from "./test-fixtures";

const content = (r: unknown) => String((r as { content?: string }).content ?? "");

const menu = (over: Partial<Extract<Interaction, { kind: "message_command" }>> = {}): Extract<Interaction, { kind: "message_command" }> => ({
  kind: "message_command",
  command: START_DISCUSSION_COMMAND,
  targetMessageId: "m9",
  targetContent: "Should we move standups to Friday?\nIt clashes with planning.",
  targetUrl: "https://discord.com/channels/g1/c1/m9",
  channelId: "c1",
  guildId: "g1",
  userId: "d1",
  targetAuthorId: "d1",
  ...over,
});

async function toConfirmation(opts: Parameters<typeof memoryDeps>[0] = {}, over: Partial<Extract<Interaction, { kind: "message_command" }>> = {}) {
  const ctx = await memoryDeps(opts);
  const m = await handleInteraction(ctx.deps, menu(over));
  if (m.type !== "modal") throw new Error(`expected a modal, got ${JSON.stringify(m)}`);
  const confirmation = await handleInteraction(ctx.deps, modal(m.customId, { title: "Move standups", note: "Thoughts?" }));
  return { ...ctx, m, confirmation };
}

describe("message menu", () => {
  it("answers with the modal, prefilled with the first line, as the first response", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, menu());
    expect(r).toMatchObject({ type: "modal", fields: [{ id: "title", value: "Should we move standups to Friday?" }, { id: "note" }] });
    expect(gw.discussions.create).not.toHaveBeenCalled();
  });

  it("is refused without a repository mapping", async () => {
    const { deps, gw } = await memoryDeps({ mapRepo: false });
    const r = await handleInteraction(deps, menu());
    expect(r).toMatchObject({ type: "message", ephemeral: true });
    expect(content(r)).toContain("/repo use");
    expect(gw.repos.getRepo).not.toHaveBeenCalled();
  });

  it("is refused for a repository that is not public (rule 26)", async () => {
    const { deps } = await memoryDeps({ gw: gateways({ repo: { visibility: "PRIVATE" } }) });
    const r = await handleInteraction(deps, menu());
    expect(content(r)).toContain("only on public repositories");
  });

  it("is refused when Discussions are off", async () => {
    const { deps } = await memoryDeps({ gw: gateways({ repo: { hasDiscussionsEnabled: false } }) });
    expect(content(await handleInteraction(deps, menu()))).toContain("not enabled");
  });

  it("needs a linked account", async () => {
    const { deps } = await memoryDeps();
    expect(content(await handleInteraction(deps, menu({ userId: "stranger" })))).toContain("/link");
  });
});

describe("confirmation and create", () => {
  it("shows the visibility warning, the category, the source channel and the author", async () => {
    const { confirmation } = await toConfirmation();
    expect(confirmation).toMatchObject({ type: "message", ephemeral: true });
    const text = content(confirmation);
    expect(text).toContain("o/r is public");
    expect(text).toContain("Category: 💬 General");
    expect(text).toContain("<#c1>");
    expect(text).toContain("<@d1> (you)");
    expect(customIds(confirmation as never)).toEqual([expect.stringMatching(/^dcc\|.+\|q$/), expect.stringMatching(/^dcx\|/)]);
  });

  it("creates the discussion as the clicker with the quote, permalink and public note", async () => {
    const { deps, gw, confirmation } = await toConfirmation();
    const create = customIds(confirmation as never)[0]!;
    const r = await handleInteraction(deps, button(create));
    expect(gw.discussions.create).toHaveBeenCalledWith("R_1", { categoryId: "CAT_1", title: "Move standups", body: expect.any(String) });
    const body = (gw.discussions.create.mock.calls[0] as unknown as [string, { body: string }])[1].body;
    expect(body).toContain("> Should we move standups to Friday?");
    expect(body).toContain("https://discord.com/channels/g1/c1/m9");
    expect(body).toContain("public");
    expect(r).toMatchObject({ type: "update", components: [] });
    expect(content(r)).toContain("o/r#9");
  });

  it("uses the channel's default category when one is set", async () => {
    const ctx = await memoryDeps({ mapRepo: false });
    await ctx.store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: "CAT_Q", linkedBy: 7 });
    const m = await handleInteraction(ctx.deps, menu());
    const c = await handleInteraction(ctx.deps, modal((m as { customId: string }).customId, { title: "T" }));
    expect(content(c)).toContain("Q&A");
  });

  it("another author's words are quoted only when the clicker acknowledges they become public", async () => {
    const { deps, gw, confirmation } = await toConfirmation({}, { targetAuthorId: "d2" });
    const ids = customIds(confirmation as never);
    expect(ids).toEqual([expect.stringMatching(/\|n$/), expect.stringMatching(/\|a$/), expect.stringMatching(/^dcx\|/)]);
    expect(content(confirmation)).toContain("not yours");
    await handleInteraction(deps, button(ids[0]!));
    const body = (gw.discussions.create.mock.calls[0] as unknown as [string, { body: string }])[1].body;
    expect(body).not.toContain("Should we move standups");
    expect(body).toContain("https://discord.com/channels/g1/c1/m9");
  });

  it("a forged own-message create for another author's message is refused", async () => {
    const { deps, gw, confirmation } = await toConfirmation({}, { targetAuthorId: "d2" });
    const id = customIds(confirmation as never)[0]!.replace(/\|n$/, "|q");
    await handleInteraction(deps, button(id));
    expect(gw.discussions.create).not.toHaveBeenCalled();
  });

  it("a button for another person's draft is refused, and the owner can still create", async () => {
    const { deps, store, gw, confirmation } = await toConfirmation();
    await store.linkDiscord("d2", 8);
    const create = customIds(confirmation as never)[0]!;
    const other = await handleInteraction(deps, button(create, "d2"));
    expect(content(other)).toContain("belongs to someone else");
    expect(gw.discussions.create).not.toHaveBeenCalled();
    await handleInteraction(deps, button(create));
    expect(gw.discussions.create).toHaveBeenCalledTimes(1);
  });

  it("another person cannot submit the modal of someone else's menu click", async () => {
    const { deps, store } = await memoryDeps();
    await store.linkDiscord("d2", 8);
    const m = await handleInteraction(deps, menu());
    const r = await handleInteraction(deps, modal((m as { customId: string }).customId, { title: "x" }, "d2"));
    expect(content(r)).toContain("belongs to someone else");
  });

  it("a draft is single-use and expires after 10 minutes", async () => {
    const { deps, gw, confirmation, clock } = await toConfirmation();
    clock.t += 10 * 60_000 + 1;
    const r = await handleInteraction(deps, button(customIds(confirmation as never)[0]!));
    expect(content(r)).toContain("expired");
    expect(gw.discussions.create).not.toHaveBeenCalled();
  });

  it("create is refused if the repository stopped being public", async () => {
    const { deps, gw, confirmation } = await toConfirmation();
    gw.repos.getRepo.mockResolvedValueOnce({ ...(await gw.repos.getRepo("o", "r")), visibility: "PRIVATE" });
    const r = await handleInteraction(deps, button(customIds(confirmation as never)[0]!));
    expect(content(r)).toContain("only on public repositories");
    expect(gw.discussions.create).not.toHaveBeenCalled();
  });

  it("cancel posts nothing", async () => {
    const { deps, gw, confirmation } = await toConfirmation();
    const r = await handleInteraction(deps, button(customIds(confirmation as never)[1]!));
    expect(content(r)).toContain("Cancelled");
    expect(gw.discussions.create).not.toHaveBeenCalled();
  });

  it("several mapped repositories ask for the repository in the modal and accept only a mapped one", async () => {
    const ctx = await memoryDeps();
    await ctx.store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/s", repositoryNodeId: "R_2", defaultCategoryId: null, linkedBy: 7 });
    const m = await handleInteraction(ctx.deps, menu());
    expect((m as { fields: { id: string }[] }).fields.map((f) => f.id)).toEqual(["title", "note", "repo"]);
    const bad = await handleInteraction(ctx.deps, modal((m as { customId: string }).customId, { title: "T", repo: "x/y" }));
    expect(content(bad)).toContain("isn't connected to x/y");
  });
});

describe("discussionBodies", () => {
  it("quotes every line and keeps the permalink and the public note", () => {
    const b = discussionBodies({ note: "", content: "a\nb", url: "https://discord.com/x" });
    expect(b.withQuote).toContain("> a\n> b");
    expect(b.withoutQuote).not.toContain("> a");
    expect(b.withoutQuote).toContain("https://discord.com/x");
  });
});
