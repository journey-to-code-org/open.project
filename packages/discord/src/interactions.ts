// Framework-free interaction router. bot.ts maps discord.js objects to Interaction and maps Reply back.
// All decisions live here (DESIGN.md 3.9). This module must not import discord.js.
import type { ActingGateways, RepoGateConfig } from "@open-project/core";
import type { Store } from "@open-project/store";
import { errorMessage } from "./common";
import { decodeCustomId, OPS } from "./custom-id";
import { cancelDiscussionCreate, confirmDiscussionCreate, START_DISCUSSION_COMMAND, startDiscussionFromMessage, submitDiscussionModal } from "./discussion-actions";
import type { DraftStore } from "./draft-store";
import { autocompleteChoices, runCommand, type CommandContext } from "./handlers";
import { discussionRefresh, pollVote, pollVoteConfirm } from "./poll";
import { draftCreateConfirm, promoteConfirm } from "./project-actions";
import { approveConfirm, approveStart, mergeConfirm, mergeStart, requestChangesConfirm, requestChangesStart, requestChangesSubmit } from "./pull-actions";

export interface DiscordDeps {
  store: Store;
  /** Gateways that act as the linked GitHub user (ADR 0003). Built by the server's GitHub adapter. */
  forUser(githubId: number): Promise<ActingGateways>;
  installationIdForOwner(owner: string): Promise<number | null>;
  viewerCanRead(githubId: number, repositoryNodeId: string): Promise<boolean>;
  publicUrl: string;
  now: () => number;
  drafts: DraftStore;
  /** REPO_GATES entries. Discord merges need one for the repository (default-deny, DESIGN.md 5.4). */
  repoGates?: RepoGateConfig[];
}

export type Interaction =
  | { kind: "autocomplete"; command: string; focused: string; options: Record<string, string | number | boolean | undefined>; channelId: string; userId: string }
  | {
      kind: "command";
      command: string;
      subcommand: string | null;
      options: Record<string, string | number | boolean | undefined>;
      channelId: string;
      guildId: string | null;
      userId: string;
      memberCanManageChannels: boolean;
    }
  | {
      kind: "message_command";
      command: string;
      targetMessageId: string;
      targetContent: string;
      targetUrl: string;
      channelId: string;
      guildId: string | null;
      userId: string;
      /** Added in Wave 2: the message author, so only the clicker's own words are quoted by default (rule 26). */
      targetAuthorId?: string | null;
    }
  | { kind: "button"; customId: string; channelId: string; messageId: string | null; userId: string }
  | { kind: "modal"; customId: string; fields: Record<string, string>; channelId: string; userId: string };

/** At most 5 buttons per row (VERIFIED). */
export interface ActionRow {
  buttons: { customId?: string; url?: string; label: string; style: "primary" | "secondary" | "success" | "danger" | "link"; disabled?: boolean }[];
}

export interface Embed {
  title?: string;
  description?: string;
  url?: string;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: string;
}

export type Reply =
  /** ephemeral defaults to true (DESIGN.md 3.9): a public reply needs an explicit share action. */
  | { type: "message"; content: string; ephemeral?: boolean; components?: ActionRow[]; embeds?: Embed[] }
  /** Edits the message the button is on. */
  | { type: "update"; content?: string; components?: ActionRow[]; embeds?: Embed[] }
  | {
      type: "modal";
      customId: string;
      title: string;
      fields: { id: string; label: string; style: "short" | "paragraph"; value?: string; required: boolean; maxLength: number }[];
    }
  | { type: "choices"; choices: { name: string; value: string }[] }
  | { type: "defer_update" };

type MessageReply = Extract<Reply, { type: "message" }>;

type ButtonInteraction = Extract<Interaction, { kind: "button" }>;
type ModalInteraction = Extract<Interaction, { kind: "modal" }>;

/** Button handlers by operation (DESIGN.md 4.5). Each re-reads its target as the clicking person. */
const BUTTONS: Record<string, (deps: DiscordDeps, i: ButtonInteraction, parts: string[]) => Promise<Reply>> = {
  [OPS.pollVote]: pollVote,
  [OPS.pollVoteConfirm]: pollVoteConfirm,
  [OPS.discussionView]: discussionRefresh,
  [OPS.prApprove]: approveStart,
  [OPS.prApproveConfirm]: approveConfirm,
  [OPS.prChanges]: requestChangesStart,
  [OPS.prMerge]: mergeStart,
  [OPS.prMergeConfirm]: mergeConfirm,
  [OPS.discussionCreateConfirm]: confirmDiscussionCreate,
  [OPS.discussionCreateCancel]: cancelDiscussionCreate,
  [OPS.prChangesConfirm]: requestChangesConfirm,
  [OPS.promoteConfirm]: promoteConfirm,
  [OPS.draftCreateConfirm]: draftCreateConfirm,
};

const MODALS: Record<string, (deps: DiscordDeps, i: ModalInteraction, parts: string[]) => Promise<Reply>> = {
  [OPS.prChangesModal]: requestChangesSubmit,
  [OPS.discussionCreateModal]: submitDiscussionModal,
};

/** How a button is answered, so bot.ts can defer correctly: a modal cannot follow a deferral. */
export type ComponentResponse = "modal" | "update" | "message";

const UPDATE_OPS: ReadonlySet<string> = new Set([
  OPS.discussionView,
  OPS.pollVoteConfirm,
  OPS.prApproveConfirm,
  OPS.prMergeConfirm,
  OPS.discussionCreateConfirm,
  OPS.discussionCreateCancel,
  OPS.prChangesConfirm,
  OPS.promoteConfirm,
  OPS.draftCreateConfirm,
]);

export function componentResponse(customId: string): ComponentResponse {
  const op = decodeCustomId(customId)?.op;
  if (op === OPS.prChanges) return "modal";
  if (op && UPDATE_OPS.has(op)) return "update";
  return "message";
}

/**
 * Subcommands that change a channel's mapping or schedules. Discord cannot scope default member permissions to
 * a subcommand, so the check happens here, on the interaction (DESIGN.md 8, rule 8). /standup and /report also
 * carry default_member_permissions, and are checked here as well because a server can override that default.
 */
export function requiresManageChannels(command: string, subcommand: string | null): boolean {
  if (command === "project" || command === "repo") return subcommand === "use" || subcommand === "unuse";
  return command === "standup" || command === "report";
}

function ephemeral(content: string): MessageReply {
  return { type: "message", content, ephemeral: true };
}

async function guarded(run: () => Promise<Reply>): Promise<Reply> {
  try {
    return await run();
  } catch (err) {
    return ephemeral(errorMessage(err));
  }
}

export async function handleInteraction(deps: DiscordDeps, i: Interaction): Promise<Reply> {
  switch (i.kind) {
    case "command": {
      if (requiresManageChannels(i.command, i.subcommand) && !i.memberCanManageChannels) {
        return ephemeral("You need the Manage Channels permission in this server for this command.");
      }
      const ctx: CommandContext = {
        discordUserId: i.userId,
        channelId: i.channelId,
        guildId: i.guildId,
        command: i.command,
        subcommand: i.subcommand,
        options: i.options,
      };
      const reply = await runCommand(deps, ctx);
      return { ...reply, ephemeral: reply.ephemeral ?? true };
    }

    case "autocomplete": {
      const ctx: CommandContext = {
        discordUserId: i.userId,
        channelId: i.channelId,
        guildId: null,
        command: i.command,
        options: i.options,
      };
      return { type: "choices", choices: (await autocompleteChoices(deps, ctx, i.focused)).slice(0, 25) };
    }

    case "button": {
      const decoded = decodeCustomId(i.customId);
      const handler = decoded ? BUTTONS[decoded.op] : undefined;
      if (!decoded || !handler) return ephemeral("This button is no longer valid.");
      return guarded(() => handler(deps, i, decoded.parts));
    }

    case "modal": {
      const decoded = decodeCustomId(i.customId);
      const handler = decoded ? MODALS[decoded.op] : undefined;
      if (!decoded || !handler) return ephemeral("This button is no longer valid.");
      return guarded(() => handler(deps, i, decoded.parts));
    }

    case "message_command":
      if (i.command !== START_DISCUSSION_COMMAND) return ephemeral(`The \`${i.command}\` action isn't supported.`);
      return guarded(() => startDiscussionFromMessage(deps, i));

    default:
      return ephemeral("This interaction isn't supported.");
  }
}
