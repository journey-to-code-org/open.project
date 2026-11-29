// Discussion cards and poll votes (DESIGN.md 3.9, D14). GitHub sends no event for poll votes, so counts are read
// on demand: the card has a Refresh button (dv), and a vote re-reads the poll before it shows the new counts.
// Votes act as the clicking person (addDiscussionPollVote through DiscussionGateway.vote). A vote on a PUBLIC
// repository needs a confirmation with the visibility warning, because GitHub has no way to take a vote back.
import type { DiscussionDetail } from "@open-project/core";
import type { ChannelRepo } from "@open-project/store";
import { actingAs, channelRepoByNode, clip, DISCORD_LIMIT, ephemeralMessage, escapeText, splitRepo, UserFacingError, visibilityWarning } from "./common";
import { encodeCustomId, OPS } from "./custom-id";
import type { ActionRow, DiscordDeps, Interaction, Reply } from "./interactions";

type Button = Extract<Interaction, { kind: "button" }>;

const MAX_OPTIONS = 20;
const BUTTONS_PER_ROW = 5;

function idOrNull(op: string, ...parts: string[]): string | null {
  try {
    return encodeCustomId(op, ...parts);
  } catch {
    return null;
  }
}

function percent(votes: number, total: number): string {
  return total > 0 ? `${Math.round((votes / total) * 100)}%` : "0%";
}

/** The card's text and buttons: one vote button per option, then Refresh and a link to GitHub. */
export function discussionCard(d: DiscussionDetail, repo: Pick<ChannelRepo, "repositoryFullName" | "repositoryNodeId">): { content: string; components: ActionRow[] } {
  const lines = [
    `💬 [${escapeText(repo.repositoryFullName)}#${d.number}](<${d.url}>) ${escapeText(d.title)}`,
    `${escapeText(d.category.name)} · ${d.state.toLowerCase()}${d.answered ? " · answered" : ""} · ${d.commentCount} comments`,
  ];
  const rows: ActionRow[] = [];
  if (d.poll) {
    const p = d.poll;
    lines.push("", `📊 **${escapeText(p.question)}**`);
    for (const o of p.options.slice(0, MAX_OPTIONS)) lines.push(`• ${escapeText(o.text)}: ${o.votes} (${percent(o.votes, p.totalVotes)})`);
    lines.push(`Total votes: ${p.totalVotes}${p.viewerHasVoted ? " · You voted" : ""}${!p.viewerCanVote && !p.viewerHasVoted ? " · You can't vote on this poll" : ""}`);
    const voteButtons = p.options.slice(0, MAX_OPTIONS).flatMap((o) => {
      const id = idOrNull(OPS.pollVote, repo.repositoryNodeId, String(d.number), o.id);
      return id ? [{ customId: id, label: clip(o.text || "(empty option)", 80), style: "secondary" as const, disabled: !p.viewerCanVote || p.viewerHasVoted }] : [];
    });
    for (let k = 0; k < voteButtons.length; k += BUTTONS_PER_ROW) rows.push({ buttons: voteButtons.slice(k, k + BUTTONS_PER_ROW) });
  }
  const refresh = idOrNull(OPS.discussionView, repo.repositoryNodeId, String(d.number));
  rows.push({
    buttons: [...(refresh ? [{ customId: refresh, label: "Refresh", style: "secondary" as const }] : []), { url: d.url, label: "Open on GitHub", style: "link" as const }],
  });
  return { content: clip(lines.join("\n"), DISCORD_LIMIT), components: rows };
}

interface DiscussionContext {
  repo: ChannelRepo;
  visibility: string;
  gw: Awaited<ReturnType<typeof actingAs>>["gw"];
  discussion: DiscussionDetail;
}

function parseNumber(s: string | undefined): number {
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1) throw new UserFacingError("This button is no longer valid.");
  return n;
}

/**
 * Re-reads the discussion as the clicker. The repository must still be mapped to this channel, and its node id
 * must match the button's, so a renamed or remapped repository cannot be confused with another.
 */
async function readDiscussion(deps: DiscordDeps, i: { userId: string; channelId: string }, repoNodeId: string, number: number): Promise<DiscussionContext> {
  const repo = await channelRepoByNode(deps.store, i.channelId, repoNodeId);
  if (!repo) throw new UserFacingError("This channel no longer tracks that repository.");
  const parsed = splitRepo(repo.repositoryFullName);
  if (!parsed) throw new UserFacingError("This channel's repository mapping is not valid.");
  const { gw } = await actingAs(deps, i.userId);
  const info = await gw.repos.getRepo(parsed.owner, parsed.name);
  if (info.id !== repoNodeId) throw new UserFacingError("This repository changed since the message was posted.");
  const discussion = await gw.discussions.get(parsed.owner, parsed.name, number);
  return { repo, visibility: info.visibility, gw, discussion };
}

/** The ephemeral card for /discussion show. */
export async function showDiscussion(deps: DiscordDeps, i: { userId: string; channelId: string }, repo: ChannelRepo, number: number): Promise<Extract<Reply, { type: "message" }>> {
  const ctx = await readDiscussion(deps, i, repo.repositoryNodeId, number);
  return ephemeralMessage(discussionCard(ctx.discussion, ctx.repo).content, { components: discussionCard(ctx.discussion, ctx.repo).components });
}

/** dv: refresh the counts on the card the button sits on. */
export async function discussionRefresh(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const ctx = await readDiscussion(deps, i, parts[0] ?? "", parseNumber(parts[1]));
  return { type: "update", ...discussionCard(ctx.discussion, ctx.repo) };
}

function checkOption(ctx: DiscussionContext, optionId: string): { text: string } {
  const poll = ctx.discussion.poll;
  if (!poll) throw new UserFacingError("This discussion has no poll.");
  const option = poll.options.find((o) => o.id === optionId);
  if (!option) throw new UserFacingError("That option is no longer on the poll.");
  if (poll.viewerHasVoted) throw new UserFacingError("You already voted on this poll. GitHub has no way to take a vote back.");
  if (!poll.viewerCanVote) throw new UserFacingError("You can't vote on this poll.");
  return option;
}

/** pv: on a PUBLIC repository, ask first (with the warning); otherwise vote and show the new counts. */
export async function pollVote(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [repoNodeId, num, optionId] = parts;
  if (!repoNodeId || !optionId) throw new UserFacingError("This button is no longer valid.");
  const ctx = await readDiscussion(deps, i, repoNodeId, parseNumber(num));
  const option = checkOption(ctx, optionId);
  if (ctx.visibility === "PUBLIC") {
    const confirm = encodeCustomId(OPS.pollVoteConfirm, repoNodeId, String(ctx.discussion.number), optionId, "P");
    const warning = visibilityWarning(ctx.visibility, ctx.repo.repositoryFullName, "Your vote");
    return ephemeralMessage(`Vote **${escapeText(option.text)}** on “${escapeText(ctx.discussion.poll!.question)}”?\n${warning}\nVotes cannot be taken back.`, {
      components: [{ buttons: [{ customId: confirm, label: "Vote", style: "success" }] }],
    });
  }
  await ctx.gw.discussions.vote(optionId);
  const after = await ctx.gw.discussions.get(...repoParts(ctx), ctx.discussion.number);
  const card = discussionCard(after, ctx.repo);
  return ephemeralMessage(`Your vote was recorded.\n${card.content}`, { components: card.components });
}

function repoParts(ctx: DiscussionContext): [string, string] {
  const parsed = splitRepo(ctx.repo.repositoryFullName)!;
  return [parsed.owner, parsed.name];
}

/** pvc: the confirmed vote. Re-checks visibility (as the server's visibilityConfirm does), votes, and updates the counts. */
export async function pollVoteConfirm(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [repoNodeId, num, optionId, shown] = parts;
  if (!repoNodeId || !optionId) throw new UserFacingError("This button is no longer valid.");
  const ctx = await readDiscussion(deps, i, repoNodeId, parseNumber(num));
  checkOption(ctx, optionId);
  if (ctx.visibility === "PUBLIC" && shown !== "P") {
    return { type: "update", content: "This repository became public after the confirmation was shown. Start again to see the warning.", components: [] };
  }
  await ctx.gw.discussions.vote(optionId);
  const after = await ctx.gw.discussions.get(...repoParts(ctx), ctx.discussion.number);
  const card = discussionCard(after, ctx.repo);
  return { type: "update", content: clip(`Your vote was recorded.\n${card.content}`, DISCORD_LIMIT), components: card.components };
}
