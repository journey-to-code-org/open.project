// Inbound chat commands (D18, ADR 0013): the same small command set for a Slack slash command and a Teams outgoing
// webhook. Every GitHub read and write acts as the GitHub person linked to the chat user (ADR 0003), so GitHub decides
// what they may see and do, exactly as for Discord. Nothing GitHub returns is stored (ADR 0001).
//
// Who sees a reply: Slack shows a slash command's reply to the sender only (ephemeral) unless we say otherwise; a Teams
// outgoing webhook can only answer in the channel. A reply marked `private` holds content read as the sender, so on a
// platform without private replies it is cut down: a board shows titles only when the project itself is public.
import { InvalidInputError, itemTitle, NotFoundError, toBoard, type ActingGateways, type Project } from "@open-project/core";
import type { ChatPlatform, Store } from "@open-project/store";
import { boardBlocks } from "./slack-actions";

export interface InboundCommand {
  platform: ChatPlatform;
  /** Slack team id, or Teams tenant id. */
  workspaceId: string;
  channelId: string;
  /** The platform's user id inside the workspace (Slack user id, Teams AAD object id). */
  userId: string;
  /** The text after the command or the bot mention. */
  text: string;
}

export interface InboundReply {
  text: string;
  /** True when only the sender should see it. A platform that cannot do that shows it in the channel. */
  private: boolean;
  /** Slack only: Block Kit blocks to show instead of the text (the interactive board, slack-actions.ts). */
  blocks?: Record<string, unknown>[];
}

export interface InboundDeps {
  store: Store;
  forUser(githubId: number): Promise<ActingGateways>;
  /** Where people make a link code: the web app's address. */
  webUrl: string;
}

/** Whether a platform can show a reply to the sender only. */
export const PRIVATE_REPLIES: Record<ChatPlatform, boolean> = { slack: true, teams: false };

const MAX_TITLE = 256;
const PER_COLUMN = 8;
const MAX_REPLY = 3500;

export class InboundUserError extends Error {}

/** "<workspace>:<user>": a chat user is only unique inside their workspace. */
export function externalUserId(cmd: Pick<InboundCommand, "workspaceId" | "userId">): string {
  return `${cmd.workspaceId}:${cmd.userId}`;
}

/** Splits "draft --public Fix the menu" into the command word and the rest, trimmed. */
export function parseCommand(text: string): { name: string; rest: string } {
  const trimmed = text.replace(/\s+/g, " ").trim();
  const space = trimmed.indexOf(" ");
  if (space === -1) return { name: trimmed.toLowerCase(), rest: "" };
  return { name: trimmed.slice(0, space).toLowerCase(), rest: trimmed.slice(space + 1).trim() };
}

/** "owner 3", "owner/3", "owner #3" or a project URL. Null when it is none of those. */
export function parseProjectRef(rest: string): { owner: string; number: number } | null {
  const url = /^<?https:\/\/github\.com\/(?:orgs|users)\/([A-Za-z0-9-]{1,39})\/projects\/(\d{1,9})(?:[/?#][^\s>]*)?>?$/.exec(rest);
  const plain = /^([A-Za-z0-9-]{1,39})(?:\s+#?|\/|#)(\d{1,9})$/.exec(rest);
  const m = url ?? plain;
  if (!m) return null;
  const number = Number(m[2]);
  return Number.isSafeInteger(number) && number > 0 ? { owner: m[1]!, number } : null;
}

/** Text that cannot add formatting, mentions or links. Slack escapes &, < and >; Teams also takes Markdown. */
export function escapeChat(platform: ChatPlatform, s: string): string {
  const oneLine = s.replace(/[\r\n\t]+/g, " ");
  const html = oneLine.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (platform === "slack") return html.replace(/@(channel|here|everyone)\b/gi, "@​$1");
  return html.replace(/([\\`*_{}[\]()#+!|~])/g, "\\$1");
}

function link(platform: ChatPlatform, url: string, text: string): string {
  return platform === "slack" ? `<${url}|${text}>` : `[${text}](${url})`;
}

export function helpText(platform: ChatPlatform, webUrl: string): string {
  const cmd = platform === "slack" ? "/openproject" : "@open.project";
  return [
    `*open.project commands* (they act as your linked GitHub account):`,
    `${cmd} link CODE: link this ${platform === "slack" ? "Slack" : "Teams"} account. Make the code under Settings, Chat accounts, at ${webUrl}`,
    `${cmd} unlink: remove the link`,
    `${cmd} use OWNER NUMBER: point this channel at a GitHub project (or paste the project URL)`,
    `${cmd} board: the project's board`,
    `${cmd} draft TITLE: add a draft issue (on a public project: draft --public TITLE)`,
    `${cmd} whoami: your link and this channel's project`,
  ].join("\n");
}

/** Runs one command. Errors a person can fix come back as a private reply; anything else is thrown for the route to log. */
export async function handleInbound(deps: InboundDeps, cmd: InboundCommand): Promise<InboundReply> {
  const { name, rest } = parseCommand(cmd.text);
  try {
    switch (name) {
      case "":
      case "help":
        return { text: helpText(cmd.platform, deps.webUrl), private: true };
      case "link":
        return await link_(deps, cmd, rest);
      case "unlink":
        await deps.store.unlinkChatIdentity(cmd.platform, externalUserId(cmd));
        return { text: "Unlinked. Commands from this account no longer act on GitHub, and channels you pointed at projects were cleared.", private: true };
      case "whoami":
        return await whoami(deps, cmd);
      case "use":
        return await use(deps, cmd, rest);
      case "board":
        return await board(deps, cmd);
      case "draft":
        return await draft(deps, cmd, rest);
      default:
        return { text: `Unknown command "${escapeChat(cmd.platform, name.slice(0, 40))}".\n${helpText(cmd.platform, deps.webUrl)}`, private: true };
    }
  } catch (err) {
    if (err instanceof InboundUserError || err instanceof InvalidInputError) return { text: err.message, private: true };
    if (err instanceof NotFoundError) return { text: "GitHub did not find that, or your account cannot see it.", private: true };
    if ((err as Error | null)?.name === "ReauthRequired") {
      return { text: `Your GitHub sign-in for open.project has expired. Sign in again at ${deps.webUrl}, then try again.`, private: true };
    }
    throw err;
  }
}

async function actingAs(deps: InboundDeps, cmd: InboundCommand): Promise<{ githubId: number; gw: ActingGateways }> {
  const githubId = await deps.store.githubIdForChatIdentity(cmd.platform, externalUserId(cmd));
  if (githubId === null) {
    throw new InboundUserError(`Link your GitHub account first: make a code under Settings, Chat accounts, at ${deps.webUrl}, then send "link CODE".`);
  }
  return { githubId, gw: await deps.forUser(githubId) };
}

async function channelProject(deps: InboundDeps, cmd: InboundCommand) {
  const m = await deps.store.getChatInboundChannel(cmd.platform, cmd.workspaceId, cmd.channelId);
  if (!m) throw new InboundUserError('This channel is not pointed at a project yet. Send "use OWNER NUMBER" first.');
  return m;
}

async function link_(deps: InboundDeps, cmd: InboundCommand, rest: string): Promise<InboundReply> {
  if (!rest) throw new InboundUserError(`Send "link CODE" with the code from Settings, Chat accounts, at ${deps.webUrl}.`);
  // The code is spent here, so a code that was posted in a channel cannot be used a second time by anyone.
  const githubId = await deps.store.consumeChatLinkCode(rest);
  if (githubId === null) throw new InboundUserError("That code is not valid. Codes work once and for 10 minutes: make a new one.");
  await deps.store.linkChatIdentity(cmd.platform, externalUserId(cmd), githubId);
  const login = (await deps.store.getUser(githubId))?.login;
  return { text: `Linked to GitHub${login ? ` @${escapeChat(cmd.platform, login)}` : ""}. Commands from this account now act as that GitHub account.`, private: true };
}

async function whoami(deps: InboundDeps, cmd: InboundCommand): Promise<InboundReply> {
  const githubId = await deps.store.githubIdForChatIdentity(cmd.platform, externalUserId(cmd));
  const login = githubId === null ? null : (await deps.store.getUser(githubId))?.login ?? null;
  const m = await deps.store.getChatInboundChannel(cmd.platform, cmd.workspaceId, cmd.channelId);
  const who = githubId === null ? "This account is not linked to GitHub." : `Linked to GitHub${login ? ` @${escapeChat(cmd.platform, login)}` : ""}.`;
  const where = m ? `This channel works on a project of ${escapeChat(cmd.platform, m.owner)}.` : "This channel is not pointed at a project.";
  return { text: `${who} ${where}`, private: true };
}

async function use(deps: InboundDeps, cmd: InboundCommand, rest: string): Promise<InboundReply> {
  const ref = parseProjectRef(rest);
  if (!ref) throw new InboundUserError('Send "use OWNER NUMBER", for example "use journey-to-code-org 3", or paste the project URL.');
  const { githubId, gw } = await actingAs(deps, cmd);
  // Reading the project as the person proves they can see it before the channel is pointed at it.
  const project = await gw.projects.findProject(ref.owner, ref.number);
  await deps.store.setChatInboundChannel({
    platform: cmd.platform,
    workspaceId: cmd.workspaceId,
    channelId: cmd.channelId,
    projectNodeId: project.id,
    owner: project.owner,
    linkedBy: githubId,
  });
  // The title is not repeated: on Teams this reply is seen by the whole channel.
  return { text: `This channel now works on ${escapeChat(cmd.platform, project.owner)}'s project #${project.number}.`, private: false };
}

async function board(deps: InboundDeps, cmd: InboundCommand): Promise<InboundReply> {
  const m = await channelProject(deps, cmd);
  const { gw } = await actingAs(deps, cmd);
  const project = await gw.projects.getProject(m.projectNodeId);
  // Slack's reply is private to the sender, so it can carry the interactive board (titles, Move to…, Refresh).
  if (cmd.platform === "slack") {
    const interactive = boardBlocks(project, deps.webUrl);
    return { text: interactive.text, blocks: interactive.blocks, private: true };
  }
  return { text: boardText(cmd.platform, project, PRIVATE_REPLIES[cmd.platform] || project.public), private: true };
}

/** The board as text. Without titles (a private project answered in a Teams channel), only the column counts. */
export function boardText(platform: ChatPlatform, project: Project, withTitles: boolean): string {
  const lines = [`${link(platform, project.url, withTitles ? escapeChat(platform, project.title) : `Project #${project.number}`)}`];
  for (const col of toBoard(project)) {
    if (!col.option && col.items.length === 0) continue;
    lines.push(`${escapeChat(platform, col.option?.name ?? "No status")}: ${col.items.length}`);
    if (!withTitles) continue;
    for (const item of col.items.slice(0, PER_COLUMN)) {
      const c = item.content;
      const label = c.type === "ISSUE" || c.type === "PULL_REQUEST" ? `${escapeChat(platform, c.repository)}#${c.number} ` : c.type === "DRAFT_ISSUE" ? "draft: " : "";
      lines.push(`  - ${label}${escapeChat(platform, itemTitle(item).slice(0, 120))}`);
    }
    if (col.items.length > PER_COLUMN) lines.push(`  - and ${col.items.length - PER_COLUMN} more`);
  }
  if (!withTitles) lines.push("Titles are not shown here because this channel can see the reply and the project is private. Open the link to see them.");
  const text = lines.join("\n");
  return text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY - 1)}…` : text;
}

async function draft(deps: InboundDeps, cmd: InboundCommand, rest: string): Promise<InboundReply> {
  let title = rest;
  let confirmedPublic = false;
  if (/^--public(\s|$)/i.test(title)) {
    confirmedPublic = true;
    title = title.replace(/^--public\s*/i, "");
  }
  if (!title) throw new InboundUserError('Send "draft TITLE".');
  if (title.length > MAX_TITLE) throw new InboundUserError(`A title has at most ${MAX_TITLE} characters.`);
  const m = await channelProject(deps, cmd);
  const { gw } = await actingAs(deps, cmd);
  // A draft on a public project is visible to anyone, so it needs the same confirmation as in the web app (D48).
  if ((await gw.projects.isPublic(m.projectNodeId)) && !confirmedPublic) {
    throw new InboundUserError("This project is public, so the draft will be visible to anyone. To go ahead, send: draft --public " + title);
  }
  await gw.projects.createDraft(m.projectNodeId, title);
  return { text: `Draft added: ${escapeChat(cmd.platform, title)}`, private: false };
}

/**
 * A Slack slash command's response_url: https://hooks.slack.com/commands/<team>/<id>/<token>, and nothing else, so a
 * forged request cannot make the server post somewhere else. The request is signed anyway; this is a second guard.
 */
export function isSlackResponseUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (
    u.protocol === "https:" &&
    u.hostname === "hooks.slack.com" &&
    u.port === "" &&
    u.username === "" &&
    u.password === "" &&
    u.search === "" &&
    u.hash === "" &&
    /^\/commands\/[A-Z0-9]{1,32}\/[0-9]{1,32}\/[A-Za-z0-9]{1,64}$/.test(u.pathname)
  );
}

/** The command text of a Teams message: the bot's <at> mention and any markup removed. */
export function teamsCommandText(html: string): string {
  return html
    .replace(/<at>[^<]*<\/at>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}
