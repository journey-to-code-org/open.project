// Message context menu "Start a discussion from this" (DESIGN.md 3.9, rules 6 and 26).
// 1. The menu answers with a modal first (Discord allows no deferral before a modal), after store checks and one
//    read of the repository as the clicker: the channel must map a PUBLIC repository with Discussions on.
// 2. The modal submit stores a draft (10 minutes, in process) and shows an ephemeral confirmation with the
//    visibility warning, the category, the source channel and the message author.
// 3. Create re-reads the repository as the clicker and creates the discussion with their token (ADR 0003).
// Only the clicker's own message is quoted, unless they choose the button that says the author's words become public.
import { escapeText, actingAs, channelRepoFor, clip, DISCORD_LIMIT, ephemeralMessage, splitRepo, UserFacingError, visibilityWarning } from "./common";
import { encodeCustomId, OPS } from "./custom-id";
import type { DiscordDeps, Interaction, Reply } from "./interactions";

export const START_DISCUSSION_COMMAND = "Start a discussion from this";

type MessageCommand = Extract<Interaction, { kind: "message_command" }>;
type Button = Extract<Interaction, { kind: "button" }>;
type Modal = Extract<Interaction, { kind: "modal" }>;

const TITLE_MAX = 100;
const NOTE_MAX = 1000;
const QUOTE_MAX = 3000;

export const FIELD_TITLE = "title";
export const FIELD_NOTE = "note";
export const FIELD_REPO = "repo";

/** What the menu click captured. Held in process for 10 minutes (D27). */
interface SourceDraft {
  stage: "source";
  userId: string;
  channelId: string;
  content: string;
  url: string;
  authorId: string | null;
  repo: string | null;
}

/** What the confirmation shows. The create step needs nothing else. */
interface ConfirmDraft {
  stage: "confirm";
  userId: string;
  channelId: string;
  repositoryFullName: string;
  repositoryNodeId: string;
  visibility: string;
  categoryId: string;
  title: string;
  withQuote: string;
  withoutQuote: string;
  ownMessage: boolean;
}

function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "").trim();
}

function quote(s: string): string {
  return clip(s, QUOTE_MAX)
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n");
}

const PUBLIC_NOTE = "_Started from a Discord message with open.project. This discussion is public._";

export function discussionBodies(o: { note: string; content: string; url: string }): { withQuote: string; withoutQuote: string } {
  const note = o.note.trim();
  const link = `From Discord: ${o.url}`;
  const withoutQuote = [note, link, PUBLIC_NOTE].filter(Boolean).join("\n\n");
  const withQuote = [note, quote(o.content), link, PUBLIC_NOTE].filter(Boolean).join("\n\n");
  return { withQuote, withoutQuote };
}

async function readPublicRepo(deps: DiscordDeps, userId: string, fullName: string) {
  const parsed = splitRepo(fullName);
  if (!parsed) throw new UserFacingError("This channel's repository mapping is not valid.");
  const { githubId, gw } = await actingAs(deps, userId);
  const repo = await gw.repos.getRepo(parsed.owner, parsed.name);
  // Rule 26: a channel mapped to a repository that is not public is refused.
  if (repo.visibility !== "PUBLIC") throw new UserFacingError(`Discussions can be started from Discord only on public repositories, and ${fullName} is not public.`);
  if (!repo.hasDiscussionsEnabled) throw new UserFacingError(`Discussions are not enabled on ${fullName}.`);
  return { githubId, gw, repo, parsed };
}

/** Step 1: the context menu. Answers with the modal, or with an ephemeral refusal. */
export async function startDiscussionFromMessage(deps: DiscordDeps, i: MessageCommand): Promise<Reply> {
  if ((await deps.store.githubIdForDiscord(i.userId)) === null) return ephemeralMessage("Link your GitHub account first with `/link`.");
  const repos = await deps.store.reposForChannel(i.channelId);
  if (repos.length === 0) return ephemeralMessage("This channel isn't connected to a repository. Run `/repo use` first.");
  const first = repos[0]!;
  // One read, so the modal still answers inside Discord's window. With several repositories the choice is checked on submit.
  if (repos.length === 1) await readPublicRepo(deps, i.userId, first.repositoryFullName);
  if (!i.targetContent.trim()) return ephemeralMessage("That message has no text to start a discussion from.");

  const draft: SourceDraft = {
    stage: "source",
    userId: i.userId,
    channelId: i.channelId,
    content: i.targetContent,
    url: i.targetUrl,
    authorId: i.targetAuthorId ?? null,
    repo: repos.length === 1 ? first.repositoryFullName : null,
  };
  const id = deps.drafts.put(draft);
  const fields: Extract<Reply, { type: "modal" }>["fields"] = [
    { id: FIELD_TITLE, label: "Title", style: "short", value: clip(firstLine(i.targetContent), TITLE_MAX), required: true, maxLength: TITLE_MAX },
    { id: FIELD_NOTE, label: "Your note (optional, public)", style: "paragraph", required: false, maxLength: NOTE_MAX },
  ];
  if (repos.length > 1) {
    fields.push({ id: FIELD_REPO, label: "Repository (owner/name)", style: "short", value: first.repositoryFullName, required: true, maxLength: 140 });
  }
  return { type: "modal", customId: encodeCustomId(OPS.discussionCreateModal, id), title: "Start a public discussion", fields };
}

/** Step 2: the modal submit. Stores the confirmation draft and shows the warning, category, channel and author. */
export async function submitDiscussionModal(deps: DiscordDeps, i: Modal, parts: string[]): Promise<Reply> {
  const id = parts[0] ?? "";
  const peeked = deps.drafts.peek<SourceDraft>(id);
  if (!peeked || peeked.stage !== "source") return ephemeralMessage("This form expired. Use the message menu again.");
  if (peeked.userId !== i.userId) return ephemeralMessage("This form belongs to someone else.");
  const source = deps.drafts.take<SourceDraft>(id)!;

  const title = (i.fields[FIELD_TITLE] ?? "").trim();
  if (!title) return ephemeralMessage("Give the discussion a title.");
  const mapping = await channelRepoFor(deps.store, source.channelId, source.repo ?? i.fields[FIELD_REPO] ?? null);
  const { gw, repo, parsed } = await readPublicRepo(deps, i.userId, mapping.repositoryFullName);

  const categories = await gw.discussions.categories(parsed.owner, parsed.name);
  const category =
    categories.find((c) => c.id === mapping.defaultCategoryId) ?? categories.find((c) => c.name.toLowerCase() === "general") ?? categories[0];
  if (!category) throw new UserFacingError(`${mapping.repositoryFullName} has no discussion categories.`);

  const ownMessage = source.authorId !== null && source.authorId === i.userId;
  const bodies = discussionBodies({ note: i.fields[FIELD_NOTE] ?? "", content: source.content, url: source.url });
  const confirm: ConfirmDraft = {
    stage: "confirm",
    userId: i.userId,
    channelId: source.channelId,
    repositoryFullName: repo.nameWithOwner,
    repositoryNodeId: repo.id,
    visibility: repo.visibility,
    categoryId: category.id,
    title,
    withQuote: bodies.withQuote,
    withoutQuote: bodies.withoutQuote,
    ownMessage,
  };
  const draftId = deps.drafts.put(confirm);
  const author = source.authorId ? `<@${source.authorId}>` : "an unknown author";
  const lines = [
    `**Start a discussion on ${escapeText(repo.nameWithOwner)}?**`,
    `Title: ${escapeText(title)}`,
    `Category: ${escapeText(`${category.emoji} ${category.name}`.trim())}`,
    `From <#${source.channelId}>, a message by ${author}${ownMessage ? " (you)" : ""}`,
    visibilityWarning(repo.visibility, repo.nameWithOwner, "The discussion, with your note and the quoted message,"),
  ];
  const cancel = { customId: encodeCustomId(OPS.discussionCreateCancel, draftId), label: "Cancel", style: "secondary" as const };
  const buttons = ownMessage
    ? [{ customId: encodeCustomId(OPS.discussionCreateConfirm, draftId, "q"), label: "Create", style: "success" as const }, cancel]
    : [
        { customId: encodeCustomId(OPS.discussionCreateConfirm, draftId, "n"), label: "Create without their words", style: "success" as const },
        { customId: encodeCustomId(OPS.discussionCreateConfirm, draftId, "a"), label: "Create with their words (public)", style: "danger" as const },
        cancel,
      ];
  if (!ownMessage) lines.push("This message is not yours. Its words are quoted only if you choose “Create with their words”, which makes them public.");
  return ephemeralMessage(clip(lines.filter(Boolean).join("\n"), DISCORD_LIMIT), { components: [{ buttons }] });
}

function takeOwnConfirm(deps: DiscordDeps, i: Button, id: string): ConfirmDraft | Reply {
  const peeked = deps.drafts.peek<ConfirmDraft>(id);
  if (!peeked || peeked.stage !== "confirm") return { type: "update", content: "This confirmation expired. Use the message menu again.", components: [] };
  // Refused without consuming, so the owner's draft survives a click by someone else.
  if (peeked.userId !== i.userId) return ephemeralMessage("This confirmation belongs to someone else.");
  return deps.drafts.take<ConfirmDraft>(id)!;
}

/** Step 3: create (dcc). q = own message quoted; a = another author's words, acknowledged; n = without the quote. */
export async function confirmDiscussionCreate(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [id, mode] = parts;
  if (mode !== "q" && mode !== "a" && mode !== "n") return ephemeralMessage("This button is no longer valid.");
  const draft = takeOwnConfirm(deps, i, id ?? "");
  if ("type" in draft) return draft;
  if (mode === "q" && !draft.ownMessage) return { type: "update", content: "This button is no longer valid.", components: [] };

  const { gw, repo } = await readPublicRepo(deps, i.userId, draft.repositoryFullName);
  if (repo.id !== draft.repositoryNodeId) return { type: "update", content: "This repository changed since the confirmation was shown. Start again.", components: [] };
  // The confirmation showed a public warning; the repository must still be the one that was shown (DESIGN.md 5.0).
  if (repo.visibility !== draft.visibility) return { type: "update", content: "This repository's visibility changed. Start again.", components: [] };

  const body = mode === "n" ? draft.withoutQuote : draft.withQuote;
  const created = await gw.discussions.create(repo.id, { categoryId: draft.categoryId, title: draft.title, body });
  return {
    type: "update",
    content: `✅ Started [${escapeText(repo.nameWithOwner)}#${created.number}](<${created.url}>) ${escapeText(created.title)}`,
    components: [],
  };
}

/** dcx: cancel and forget the draft. */
export async function cancelDiscussionCreate(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const draft = takeOwnConfirm(deps, i, parts[0] ?? "");
  if ("type" in draft) return draft;
  return { type: "update", content: "Cancelled. Nothing was posted.", components: [] };
}
