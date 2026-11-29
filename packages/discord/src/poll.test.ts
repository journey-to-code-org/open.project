// Poll buttons (DESIGN.md 3.9, D14): vote as the linked person, confirm first on a PUBLIC repository, refresh on demand.
import { describe, expect, it } from "vitest";
import { handleInteraction } from "./interactions";
import { discussionCard } from "./poll";
import { button, customIds, discussionDetail, gateways, memoryDeps, REPO_NODE } from "./test-fixtures";

const content = (r: unknown) => String((r as { content?: string }).content ?? "");

describe("discussionCard", () => {
  it("shows the counts and one vote button per option, plus refresh", () => {
    const card = discussionCard(discussionDetail(), { repositoryFullName: "o/r", repositoryNodeId: REPO_NODE });
    expect(card.content).toContain("Monday: 2 (67%)");
    expect(card.content).toContain("Total votes: 3");
    expect(customIds(card)).toEqual([`pv|${REPO_NODE}|3|OPT_1`, `pv|${REPO_NODE}|3|OPT_2`, `dv|${REPO_NODE}|3`]);
  });

  it("disables the vote buttons once the viewer has voted", () => {
    const d = discussionDetail();
    const card = discussionCard({ ...d, poll: { ...d.poll!, viewerHasVoted: true } }, { repositoryFullName: "o/r", repositoryNodeId: REPO_NODE });
    expect(card.components[0]!.buttons.every((b) => b.disabled)).toBe(true);
  });

  it("escapes @everyone in a poll question", () => {
    const d = discussionDetail();
    const card = discussionCard({ ...d, poll: { ...d.poll!, question: "@everyone vote" } }, { repositoryFullName: "o/r", repositoryNodeId: REPO_NODE });
    expect(card.content).not.toContain("@everyone");
  });
});

describe("poll votes", () => {
  it("/discussion show answers privately with the poll card", async () => {
    const { deps } = await memoryDeps();
    const r = await handleInteraction(deps, {
      kind: "command",
      command: "discussion",
      subcommand: "show",
      options: { number: 3 },
      channelId: "c1",
      guildId: "g1",
      userId: "d1",
      memberCanManageChannels: false,
    });
    expect(r).toMatchObject({ type: "message", ephemeral: true });
    expect(customIds(r as never)).toContain(`pv|${REPO_NODE}|3|OPT_1`);
  });

  it("a vote on a public repository asks first, with the warning, and does not vote yet", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pv|${REPO_NODE}|3|OPT_2`));
    expect(content(r)).toContain("o/r is public");
    expect(customIds(r as never)).toEqual([`pvc|${REPO_NODE}|3|OPT_2|P`]);
    expect(gw.discussions.vote).not.toHaveBeenCalled();
  });

  it("the confirmed vote acts as the linked person and updates the message with new counts", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pvc|${REPO_NODE}|3|OPT_2|P`));
    expect(deps.forUser).toHaveBeenCalledWith(7);
    expect(gw.discussions.vote).toHaveBeenCalledWith("OPT_2");
    expect(r).toMatchObject({ type: "update" });
    expect(content(r)).toContain("Friday: 2 (50%)");
    expect(content(r)).toContain("Total votes: 4");
    expect(content(r)).toContain("You voted");
  });

  it("a vote on a private repository is cast at once and shows the new counts", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ repo: { visibility: "PRIVATE" } }) });
    const r = await handleInteraction(deps, button(`pv|${REPO_NODE}|3|OPT_1`));
    expect(gw.discussions.vote).toHaveBeenCalledWith("OPT_1");
    expect(content(r)).toContain("Monday: 3");
  });

  it("refuses a second vote, because GitHub has no un-vote", async () => {
    const d = discussionDetail();
    const { deps, gw } = await memoryDeps({ gw: gateways({ discussion: { ...d, poll: { ...d.poll!, viewerHasVoted: true } } }) });
    const r = await handleInteraction(deps, button(`pvc|${REPO_NODE}|3|OPT_1|P`));
    expect(content(r)).toContain("already voted");
    expect(gw.discussions.vote).not.toHaveBeenCalled();
  });

  it("refuses an option that is not on the poll", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pvc|${REPO_NODE}|3|OPT_9|P`));
    expect(content(r)).toContain("no longer on the poll");
    expect(gw.discussions.vote).not.toHaveBeenCalled();
  });

  it("refuses a repository this channel no longer tracks", async () => {
    const { deps, gw } = await memoryDeps({ mapRepo: false });
    const r = await handleInteraction(deps, button(`pv|${REPO_NODE}|3|OPT_1`));
    expect(content(r)).toContain("no longer tracks");
    expect(gw.discussions.get).not.toHaveBeenCalled();
  });

  it("refuses when the repository's node id no longer matches the button", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ repo: { id: "R_other" } }) });
    const r = await handleInteraction(deps, button(`pv|${REPO_NODE}|3|OPT_1`));
    expect(content(r)).toContain("changed");
    expect(gw.discussions.vote).not.toHaveBeenCalled();
  });

  it("dv refreshes the counts on demand", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`dv|${REPO_NODE}|3`));
    expect(r).toMatchObject({ type: "update" });
    expect(gw.discussions.get).toHaveBeenCalledWith("o", "r", 3);
    expect(content(r)).toContain("Total votes: 3");
  });
});
