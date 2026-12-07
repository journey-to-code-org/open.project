// Slack buttons (D18, ADR 0013): the board command's reply in Slack is interactive. Each card has a "Move to…" menu
// and the board has Refresh. A click arrives at /chat/slack/interactions, signed like a slash command, and acts as the
// GitHub person linked to the Slack user who clicked (ADR 0003). The reply replaces the board in place.
//
// Only Slack: its board reply is private to the person who asked (ephemeral), so titles are shown, as in the text
// board. Teams outgoing webhooks cannot carry buttons.
import { InvalidInputError, itemTitle, NotFoundError, toBoard, type ActingGateways, type Project } from "@open-project/core";
import type { Store } from "@open-project/store";
import { escapeChat, externalUserId, InboundUserError } from "./inbound";

/** Slack allows 50 blocks in a message. A header, a context line and the buttons leave 47 for columns and cards. */
const MAX_BLOCKS = 50;
const PER_COLUMN = 8;
const MAX_OPTIONS = 100;

export const MOVE_ACTION = "move";
export const REFRESH_ACTION = "refresh";
export const OPEN_ACTION = "open";

type Block = Record<string, unknown>;

export interface SlackBoardMessage {
  /** Plain text for notifications and screen readers that don't read blocks. */
  text: string;
  blocks: Block[];
}

const plain = (text: string, max = 150) => ({ type: "plain_text", text: text.slice(0, max), emoji: false });

/**
 * The board as Block Kit: the project as a link, each column with its count, up to 8 cards a column, each with a
 * "Move to…" menu of the Status options (the current one selected), then Refresh and a link to the board in
 * open.project. Within Slack's 50 blocks, cards are cut first and the reply says so.
 */
export function boardBlocks(project: Project, webUrl: string, note?: string): SlackBoardMessage {
  const columns = toBoard(project).filter((c) => c.option || c.items.length > 0);
  const options = (project.status?.options ?? []).slice(0, MAX_OPTIONS).map((o) => ({ text: plain(o.name, 75), value: o.id }));
  const blocks: Block[] = [{ type: "section", text: { type: "mrkdwn", text: `*<${project.url}|${escapeChat("slack", project.title)}>*` } }];
  if (note) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: escapeChat("slack", note) }] });

  const footer: Block = {
    type: "actions",
    block_id: "board",
    elements: [
      { type: "button", action_id: REFRESH_ACTION, text: plain("Refresh") },
      { type: "button", action_id: OPEN_ACTION, text: plain("Open in open.project"), url: `${webUrl.replace(/\/$/, "")}/#/projects/${encodeURIComponent(project.owner)}/${project.number}/board` },
    ],
  };
  let budget = MAX_BLOCKS - blocks.length - 2; // the footer, and a "more" context line
  let cut = 0;
  for (const col of columns) {
    if (budget <= 0) {
      cut += col.items.length;
      continue;
    }
    blocks.push({ type: "header", text: plain(`${col.option?.name ?? "No status"} (${col.items.length})`) });
    budget--;
    const shown = col.items.slice(0, Math.min(PER_COLUMN, Math.max(0, budget)));
    cut += col.items.length - shown.length;
    for (const item of shown) {
      const c = item.content;
      const label = c.type === "ISSUE" || c.type === "PULL_REQUEST" ? `${escapeChat("slack", c.repository)}#${c.number} ` : c.type === "DRAFT_ISSUE" ? "_draft_ " : "";
      const block: Block = { type: "section", block_id: `item:${item.id}`, text: { type: "mrkdwn", text: `${label}${escapeChat("slack", itemTitle(item).slice(0, 200))}` } };
      if (c.type !== "REDACTED" && options.length > 1) {
        const current = options.find((o) => o.value === item.status?.id);
        block.accessory = {
          type: "static_select",
          action_id: MOVE_ACTION,
          placeholder: plain("Move to…"),
          options,
          ...(current ? { initial_option: current } : {}),
        };
      }
      blocks.push(block);
      budget--;
    }
  }
  if (cut > 0) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `${cut} more card${cut === 1 ? "" : "s"} not shown. Open the board to see everything.` }] });
  blocks.push(footer);
  return { text: `${project.title}: ${columns.map((c) => `${c.option?.name ?? "No status"} ${c.items.length}`).join(", ")}`, blocks };
}

/** One click, as the route reads it from Slack's block_actions payload. */
export interface SlackAction {
  workspaceId: string;
  channelId: string;
  userId: string;
  actionId: string;
  blockId: string;
  /** The chosen option's value (a Status option id) for a menu. */
  value: string | null;
}

export interface SlackActionDeps {
  store: Store;
  forUser(githubId: number): Promise<ActingGateways>;
  webUrl: string;
}

/** What to send back through the action's response_url: the board to replace, or a private message. */
export type SlackActionResult = { replace: SlackBoardMessage } | { message: string } | null;

const ITEM_BLOCK = /^item:([A-Za-z0-9_=-]{1,100})$/;

/**
 * Runs a click: Refresh re-reads the board; a "Move to…" choice sets the card's Status, as the linked person, then
 * re-reads. The card must be on this channel's project, whatever the block says. The link button needs nothing.
 */
export async function handleSlackAction(deps: SlackActionDeps, a: SlackAction): Promise<SlackActionResult> {
  if (a.actionId === OPEN_ACTION) return null;
  try {
    const githubId = await deps.store.githubIdForChatIdentity("slack", externalUserId(a));
    if (githubId === null) throw new InboundUserError(`Link your GitHub account first: make a code under Settings, Chat accounts, at ${deps.webUrl}, then send "/openproject link CODE".`);
    const mapping = await deps.store.getChatInboundChannel("slack", a.workspaceId, a.channelId);
    if (!mapping) throw new InboundUserError('This channel is not pointed at a project any more. Send "/openproject use OWNER NUMBER".');
    const gw = await deps.forUser(githubId);

    if (a.actionId === REFRESH_ACTION) return { replace: boardBlocks(await gw.projects.getProject(mapping.projectNodeId), deps.webUrl) };

    if (a.actionId === MOVE_ACTION) {
      const itemId = ITEM_BLOCK.exec(a.blockId)?.[1];
      if (!itemId || !a.value) return { message: "That button didn't say which card to move." };
      const project = await gw.projects.getProject(mapping.projectNodeId);
      const item = project.items.find((i) => i.id === itemId);
      if (!item) throw new InboundUserError("That card is no longer on this channel's project. Press Refresh.");
      const option = project.status?.options.find((o) => o.id === a.value);
      if (!project.status || !option) throw new InboundUserError("That column is no longer on the board. Press Refresh.");
      if (item.status?.id === option.id) return { replace: boardBlocks(project, deps.webUrl) };
      await gw.projects.setStatus(project.id, item.id, project.status.id, option.id);
      const after = await gw.projects.getProject(mapping.projectNodeId);
      return { replace: boardBlocks(after, deps.webUrl, `Moved "${itemTitle(item).slice(0, 80)}" to ${option.name}.`) };
    }
    return null;
  } catch (err) {
    if (err instanceof InboundUserError || err instanceof InvalidInputError) return { message: err.message };
    if (err instanceof NotFoundError) return { message: "GitHub did not find that, or your account cannot see it." };
    if ((err as Error | null)?.name === "ReauthRequired") return { message: `Your GitHub sign-in for open.project has expired. Sign in again at ${deps.webUrl}, then try again.` };
    throw err;
  }
}

/**
 * The response_url of a block action: https://hooks.slack.com/actions/<team>/<id>/<token>, and nothing else, so a
 * forged payload cannot make the server post somewhere else. The request is signed anyway; this is a second guard.
 */
export function isSlackActionResponseUrl(url: string): boolean {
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
    /^\/actions\/[A-Z0-9]{1,32}\/[0-9]{1,32}\/[A-Za-z0-9]{1,64}$/.test(u.pathname)
  );
}

/** Reads the first action of a block_actions payload, or null for anything else. */
export function parseSlackActionPayload(payload: unknown): (SlackAction & { responseUrl: string }) | null {
  const p = payload as Record<string, any> | null;
  if (!p || p.type !== "block_actions" || !Array.isArray(p.actions) || p.actions.length === 0) return null;
  const action = p.actions[0];
  const workspaceId = p.team?.id ?? p.user?.team_id;
  const channelId = p.channel?.id ?? p.container?.channel_id;
  const userId = p.user?.id;
  const responseUrl = p.response_url;
  if (![workspaceId, channelId, userId, responseUrl, action?.action_id].every((v) => typeof v === "string" && v.length > 0 && v.length <= 2048)) return null;
  return {
    workspaceId,
    channelId,
    userId,
    actionId: action.action_id,
    blockId: typeof action.block_id === "string" ? action.block_id : "",
    value: typeof action.selected_option?.value === "string" ? action.selected_option.value : null,
    responseUrl,
  };
}
