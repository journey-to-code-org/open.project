// /draft and /promote confirmations (DESIGN.md 5.0, rule 6, D37, D48). A draft on a public project and a promote
// into a PUBLIC repository are public writes: the command stores what was asked (draft-store, 10 minutes, in
// process) and answers with an ephemeral confirmation that shows the visibility warning. The confirm button
// carries the "shown as public" flag; the click re-reads visibility as the clicker (ADR 0003) and refuses when
// the target is public and the warning was not shown. Promote also checks that the item is on the channel's project.
import { NotFoundError, type ActingGateways, type ProjectItem } from "@open-project/core";
import { actingAs, describeItem, ephemeralMessage, escapeText, splitRepo, UserFacingError, visibilityWarning } from "./common";
import { encodeCustomId, OPS } from "./custom-id";
import type { DiscordDeps, Interaction, Reply } from "./interactions";

type Button = Extract<Interaction, { kind: "button" }>;

interface PromoteDraft {
  stage: "promote";
  userId: string;
  channelId: string;
  projectId: string;
  itemId: string;
  repository: string;
  repositoryNodeId: string;
}

interface CreateDraft {
  stage: "draft";
  userId: string;
  channelId: string;
  projectId: string;
  title: string;
  body: string;
}

function flag(isPublic: boolean): "P" | "N" {
  return isPublic ? "P" : "N";
}

/** The item, read as the person, when it is a draft on the given project. Refuses anything else. */
export async function draftOnProject(gw: ActingGateways, itemId: string, projectId: string): Promise<ProjectItem> {
  let item;
  try {
    item = await gw.projects.getItem(itemId);
  } catch (err) {
    if (err instanceof NotFoundError) throw new UserFacingError("That item isn't on this channel's project.");
    throw err;
  }
  if (item.project.id !== projectId) throw new UserFacingError("That item isn't on this channel's project.");
  if (item.content.type !== "DRAFT_ISSUE") throw new UserFacingError("Only draft items can be promoted.");
  return item;
}

async function repoFor(gw: ActingGateways, repository: string) {
  const parsed = splitRepo(repository);
  if (!parsed) throw new UserFacingError("Repository must be written as owner/name.");
  return gw.repos.getRepo(parsed.owner, parsed.name);
}

/** /promote: a private or internal target converts now; a PUBLIC one answers with a confirmation first. */
export async function promoteStart(
  deps: DiscordDeps,
  ctx: { userId: string; channelId: string; projectId: string; gw: ActingGateways; itemId: string; repository: string },
): Promise<Extract<Reply, { type: "message" }>> {
  await draftOnProject(ctx.gw, ctx.itemId, ctx.projectId);
  const repo = await repoFor(ctx.gw, ctx.repository);
  if (repo.visibility !== "PUBLIC") {
    const item = await ctx.gw.projects.promoteDraft(ctx.itemId, repo.nameWithOwner);
    return ephemeralMessage(`Promoted to issue ${describeItem(item)}`);
  }
  const draft: PromoteDraft = {
    stage: "promote",
    userId: ctx.userId,
    channelId: ctx.channelId,
    projectId: ctx.projectId,
    itemId: ctx.itemId,
    repository: repo.nameWithOwner,
    repositoryNodeId: repo.id,
  };
  const id = deps.drafts.put(draft);
  return ephemeralMessage(
    [`Promote this draft to an issue in ${escapeText(repo.nameWithOwner)}?`, visibilityWarning(repo.visibility, repo.nameWithOwner, "The issue, with the draft's title and body,")].join("\n"),
    { components: [{ buttons: [{ customId: encodeCustomId(OPS.promoteConfirm, id, flag(true)), label: "Promote (public)", style: "danger" }] }] },
  );
}

/** /draft: a draft on a public project answers with a confirmation first (D48); otherwise it is created now. */
export async function draftStart(
  deps: DiscordDeps,
  ctx: { userId: string; channelId: string; projectId: string; gw: ActingGateways; title: string; body: string },
): Promise<Extract<Reply, { type: "message" }>> {
  if (!(await ctx.gw.projects.isPublic(ctx.projectId))) {
    const item = await ctx.gw.projects.createDraft(ctx.projectId, ctx.title, ctx.body);
    return ephemeralMessage(`Added draft ${describeItem(item)}`);
  }
  const draft: CreateDraft = { stage: "draft", userId: ctx.userId, channelId: ctx.channelId, projectId: ctx.projectId, title: ctx.title, body: ctx.body };
  const id = deps.drafts.put(draft);
  return ephemeralMessage(
    [`Add the draft “${escapeText(ctx.title)}” to this channel's project?`, "⚠️ **This project is public.** The draft's title and body will be visible to anyone on the internet."].join("\n"),
    { components: [{ buttons: [{ customId: encodeCustomId(OPS.draftCreateConfirm, id, flag(true)), label: "Add draft (public)", style: "danger" }] }] },
  );
}

function takeOwn<T extends { stage: string; userId: string; channelId: string; projectId: string }>(
  deps: DiscordDeps,
  i: Button,
  id: string,
  stage: T["stage"],
): T | Reply {
  const peeked = deps.drafts.peek<T>(id);
  if (!peeked || peeked.stage !== stage) return { type: "update", content: "This confirmation expired. Run the command again.", components: [] };
  // Refused without consuming, so the owner's confirmation survives a click by someone else.
  if (peeked.userId !== i.userId) return ephemeralMessage("This confirmation belongs to someone else.");
  return deps.drafts.take<T>(id)!;
}

async function sameChannelProject(deps: DiscordDeps, d: { channelId: string; projectId: string }): Promise<boolean> {
  return (await deps.store.getChannelProject(d.channelId))?.projectId === d.projectId;
}

/** ppc: re-reads the item and the repository as the clicker, then promotes. */
export async function promoteConfirm(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [id, shown] = parts;
  const draft = takeOwn<PromoteDraft>(deps, i, id ?? "", "promote");
  if ("type" in draft) return draft;
  if (!(await sameChannelProject(deps, draft))) return { type: "update", content: "This channel's project changed. Run the command again.", components: [] };
  const { gw } = await actingAs(deps, i.userId);
  await draftOnProject(gw, draft.itemId, draft.projectId);
  const repo = await repoFor(gw, draft.repository);
  if (repo.id !== draft.repositoryNodeId) return { type: "update", content: "This repository changed since the confirmation was shown. Run the command again.", components: [] };
  if (repo.visibility === "PUBLIC" && shown !== "P") {
    return { type: "update", content: "This repository became public after the confirmation was shown. Run the command again to see the warning.", components: [] };
  }
  const item = await gw.projects.promoteDraft(draft.itemId, repo.nameWithOwner);
  return { type: "update", content: `Promoted to issue ${describeItem(item)}`, components: [] };
}

/** pdc: re-reads the project's visibility as the clicker, then creates the draft. */
export async function draftCreateConfirm(deps: DiscordDeps, i: Button, parts: string[]): Promise<Reply> {
  const [id, shown] = parts;
  const draft = takeOwn<CreateDraft>(deps, i, id ?? "", "draft");
  if ("type" in draft) return draft;
  if (!(await sameChannelProject(deps, draft))) return { type: "update", content: "This channel's project changed. Run the command again.", components: [] };
  const { gw } = await actingAs(deps, i.userId);
  if ((await gw.projects.isPublic(draft.projectId)) && shown !== "P") {
    return { type: "update", content: "This project became public after the confirmation was shown. Run the command again to see the warning.", components: [] };
  }
  const item = await gw.projects.createDraft(draft.projectId, draft.title, draft.body);
  return { type: "update", content: `Added draft ${describeItem(item)}`, components: [] };
}
