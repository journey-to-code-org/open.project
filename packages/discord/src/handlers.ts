// Command implementations. interactions.ts decides who may run what and calls these with factory-built
// gateways (DESIGN.md 2.2). Every GitHub read or write here acts as the linked person (ADR 0003).
import { itemTitle, toBoard, type ActingGateways } from "@open-project/core";
import {
  channelRepoFor,
  clip,
  describeItem,
  DISCORD_LIMIT,
  errorMessage,
  escapeText,
  gateConfigFor,
  splitRepo,
  UserFacingError,
} from "./common";
import type { DiscordDeps, Reply } from "./interactions";
import { showDiscussion } from "./poll";
import { draftStart, promoteStart } from "./project-actions";
import { pullCard } from "./pull-actions";
import { isValidTimeZone, localDate, nextRunAt, parseLocalTime, scheduleId } from "./schedules";
import { buildReport } from "./standup";

export { describeItem } from "./common";

export interface CommandContext {
  discordUserId: string;
  channelId: string;
  guildId: string | null;
  command: string;
  subcommand?: string | null;
  options: Record<string, string | number | boolean | undefined>;
}

export interface Choice {
  name: string;
  value: string;
}

type Message = Extract<Reply, { type: "message" }>;

const LINK_TTL_MS = 10 * 60_000;
const CHOICE_TTL_MS = 60_000;
const CHOICE_LIMIT = 25;
const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const PR_LIST_LIMIT = 15;

function message(content: string): Message {
  return { type: "message", content, ephemeral: true };
}

// Promote autocomplete (DESIGN.md 3.9): choices come only from the clicker's own earlier read of the board,
// kept for 60 seconds per (person, project). With no cache, autocomplete answers with no choices.
interface CachedChoices {
  at: number;
  choices: Choice[];
}
const choiceCache = new Map<string, CachedChoices>();

function choiceKey(githubId: number, projectId: string) {
  return `${githubId}|${projectId}`;
}

/** Test hook: clears the autocomplete cache. */
export function resetChoiceCache(): void {
  choiceCache.clear();
}

async function actingGateways(deps: DiscordDeps, ctx: CommandContext): Promise<{ gw: ActingGateways; githubId: number }> {
  const githubId = await deps.store.githubIdForDiscord(ctx.discordUserId);
  if (githubId === null) throw new UserFacingError("Link your GitHub account first with `/link`.");
  return { gw: await deps.forUser(githubId), githubId };
}

async function channelProject(deps: DiscordDeps, ctx: CommandContext) {
  const m = await deps.store.getChannelProject(ctx.channelId);
  if (!m) throw new UserFacingError("This channel isn't connected to a project yet. Run `/project use`.");
  return m;
}

const REPO_HINT = "Repository must be written as owner/name.";

const commands: Record<string, (deps: DiscordDeps, ctx: CommandContext) => Promise<Message>> = {
  async link(deps, ctx) {
    if ((await deps.store.githubIdForDiscord(ctx.discordUserId)) !== null) {
      return message("Your Discord account is already linked. Run `/unlink` first to link a different GitHub account.");
    }
    const code = await deps.store.createLinkCode(ctx.discordUserId, LINK_TTL_MS);
    return message(`Connect your GitHub account (link expires in 10 minutes):\n${deps.publicUrl}/auth/github/login?link=${encodeURIComponent(code)}`);
  },

  async unlink(deps, ctx) {
    if ((await deps.store.githubIdForDiscord(ctx.discordUserId)) === null) {
      return message("Your Discord account isn't linked to GitHub.");
    }
    await deps.store.unlinkDiscord(ctx.discordUserId);
    return message(
      "Unlinked. Each project and repository mapping you made is removed, so those channels need /project use or /repo use again. Your schedules are disabled.",
    );
  },

  async project(deps, ctx) {
    if (ctx.subcommand === "use") {
      if (!ctx.guildId) throw new UserFacingError("Run this in a server channel.");
      const owner = String(ctx.options.owner ?? "").trim();
      const number = Number(ctx.options.number);
      const { gw, githubId } = await actingGateways(deps, ctx);
      // Reading the project as the user proves they can see it before we wire up the channel.
      const projectId = await gw.projects.findProjectId(owner, number);
      const project = await gw.projects.getProject(projectId);
      const installationId = await deps.installationIdForOwner(project.owner);
      await deps.store.setChannelProject({
        channelId: ctx.channelId,
        guildId: ctx.guildId,
        projectId,
        owner: project.owner,
        installationId,
        linkedBy: githubId,
      });
      // A fresh mapping by a person who can read the project starts unflagged (titles_disabled is read on send).
      await deps.store.setChannelFlags({ kind: "discord", id: ctx.channelId, titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
      const warn = installationId
        ? ""
        : `\n⚠️ open.project isn't installed on **${project.owner}**, so this channel won't get live updates until it is.`;
      return message(`This channel now tracks **${project.title}** (<${project.url}>).${warn}`);
    }

    if (ctx.subcommand === "unuse") {
      const m = await deps.store.getChannelProject(ctx.channelId);
      if (!m) return message("This channel isn't connected to a project.");
      await deps.store.clearChannelProject(ctx.channelId);
      return message("This channel no longer tracks a project.");
    }

    const m = await channelProject(deps, ctx);
    const { gw } = await actingGateways(deps, ctx);
    const p = await gw.projects.getProject(m.projectId);
    return message(`This channel tracks **${p.title}** (<${p.url}>) — ${p.items.length} items.`);
  },

  async draft(deps, ctx) {
    const m = await channelProject(deps, ctx);
    const { gw } = await actingGateways(deps, ctx);
    const title = String(ctx.options.title ?? "").trim();
    if (!title) throw new UserFacingError("Give the draft a title.");
    const body = typeof ctx.options.body === "string" ? ctx.options.body : "";
    return draftStart(deps, { userId: ctx.discordUserId, channelId: ctx.channelId, projectId: m.projectId, gw, title, body });
  },

  async board(deps, ctx) {
    const m = await channelProject(deps, ctx);
    const { gw, githubId } = await actingGateways(deps, ctx);
    const project = await gw.projects.getProject(m.projectId);

    const drafts: Choice[] = project.items
      .filter((i) => i.content.type === "DRAFT_ISSUE")
      .map((i) => ({ name: clip(itemTitle(i), 100), value: i.id }));
    choiceCache.set(choiceKey(githubId, m.projectId), { at: deps.now(), choices: drafts });

    const lines = [`**${project.title}** — <${project.url}>`];
    for (const col of toBoard(project)) {
      if (!col.option && col.items.length === 0) continue;
      lines.push(`\n__${col.option?.name ?? "No status"}__ (${col.items.length})`);
      for (const item of col.items.slice(0, 10)) lines.push(`• ${describeItem(item)}`);
      if (col.items.length > 10) lines.push(`• …and ${col.items.length - 10} more`);
    }
    return message(clip(lines.join("\n"), DISCORD_LIMIT));
  },

  async promote(deps, ctx) {
    const m = await channelProject(deps, ctx);
    const { gw } = await actingGateways(deps, ctx);
    const repo = String(ctx.options.repo ?? "").trim();
    if (!REPO_PATTERN.test(repo)) throw new UserFacingError(REPO_HINT);
    const itemId = String(ctx.options.item ?? "").trim();
    if (!itemId) throw new UserFacingError("Pick a draft to promote.");
    return promoteStart(deps, { userId: ctx.discordUserId, channelId: ctx.channelId, projectId: m.projectId, gw, itemId, repository: repo });
  },

  /** /repo use|unuse|list: the channel's repositories, for PR notices, polls and the message menu. */
  async repo(deps, ctx) {
    if (ctx.subcommand === "list") {
      // Repository names of private repositories are private (D31): the list shows only what the person can read.
      const repos = await deps.store.reposForChannel(ctx.channelId);
      if (repos.length === 0) return message("This channel isn't connected to a repository.");
      const { githubId } = await actingGateways(deps, ctx);
      const readable = [];
      for (const r of repos) if (await deps.viewerCanRead(githubId, r.repositoryNodeId)) readable.push(r);
      if (readable.length === 0) return message("This channel isn't connected to a repository.");
      return message(`This channel tracks: ${readable.map((r) => escapeText(r.repositoryFullName)).join(", ")}`);
    }
    const name = String(ctx.options.repo ?? "").trim();
    if (!REPO_PATTERN.test(name)) throw new UserFacingError(REPO_HINT);
    if (ctx.subcommand === "unuse") {
      const hit = (await deps.store.reposForChannel(ctx.channelId)).find((r) => r.repositoryFullName.toLowerCase() === name.toLowerCase());
      if (!hit) return message(`This channel isn't connected to ${escapeText(name)}.`);
      await deps.store.removeChannelRepo(ctx.channelId, hit.repositoryFullName);
      return message(`This channel no longer tracks ${escapeText(hit.repositoryFullName)}.`);
    }
    if (!ctx.guildId) throw new UserFacingError("Run this in a server channel.");
    const { gw, githubId } = await actingGateways(deps, ctx);
    const { owner, name: repoName } = splitRepo(name)!;
    // Reading the repository as the person proves they can see it before the channel is wired up.
    const info = await gw.repos.getRepo(owner, repoName);
    let defaultCategoryId: string | null = null;
    const categoryName = typeof ctx.options.category === "string" ? ctx.options.category.trim() : "";
    if (categoryName) {
      const category = (await gw.discussions.categories(owner, repoName)).find((c) => c.name.toLowerCase() === categoryName.toLowerCase());
      if (!category) throw new UserFacingError(`${info.nameWithOwner} has no discussion category named ${categoryName}.`);
      defaultCategoryId = category.id;
    }
    await deps.store.setChannelRepo({
      channelId: ctx.channelId,
      repositoryFullName: info.nameWithOwner,
      repositoryNodeId: info.id,
      defaultCategoryId,
      linkedBy: githubId,
    });
    const note =
      info.visibility === "PUBLIC"
        ? "Pull request notices for it will appear here."
        : "It is not public, so this channel gets no notices, standups or reports for it (channels show public repositories only).";
    return message(`This channel now tracks ${escapeText(info.nameWithOwner)}. ${note}`);
  },

  /** /discussion show number: an ephemeral card with the poll, read as the person. */
  async discussion(deps, ctx) {
    const number = Number(ctx.options.number);
    if (!Number.isInteger(number) || number < 1) throw new UserFacingError("Give a discussion number.");
    const mapping = await channelRepoFor(deps.store, ctx.channelId, optionalRepo(ctx));
    return showDiscussion(deps, { userId: ctx.discordUserId, channelId: ctx.channelId }, mapping, number);
  },

  /** /pr list and /pr show number: ephemeral, read as the person; show carries the quick actions. */
  async pr(deps, ctx) {
    const mapping = await channelRepoFor(deps.store, ctx.channelId, optionalRepo(ctx));
    const { owner, name } = splitRepo(mapping.repositoryFullName)!;
    const { gw } = await actingGateways(deps, ctx);
    if (ctx.subcommand === "show") {
      const number = Number(ctx.options.number);
      if (!Number.isInteger(number) || number < 1) throw new UserFacingError("Give a pull request number.");
      const pr = await gw.pulls.get(owner, name, number);
      return pullCard(pr, mapping.repositoryFullName, gateConfigFor(deps.repoGates, mapping.repositoryFullName));
    }
    const page = await gw.pulls.list(owner, name, { states: ["OPEN"], first: PR_LIST_LIMIT });
    if (page.items.length === 0) return message(`No open pull requests in ${escapeText(mapping.repositoryFullName)}.`);
    const lines = [`**Open pull requests in ${escapeText(mapping.repositoryFullName)}**`];
    for (const pr of page.items) {
      lines.push(`• 🔀 [#${pr.number}](<${pr.url}>) ${escapeText(pr.title)}${pr.isDraft ? " (draft)" : ""} · into ${escapeText(pr.baseRef)}`);
    }
    if (page.nextCursor) lines.push("…more on GitHub");
    return message(clip(lines.join("\n"), DISCORD_LIMIT));
  },

  async standup(deps, ctx) {
    return scheduleCommand(deps, ctx, "standup");
  },

  async report(deps, ctx) {
    if (ctx.subcommand === "now") {
      const m = await channelProject(deps, ctx);
      const { gw } = await actingGateways(deps, ctx);
      const tz = typeof ctx.options.timezone === "string" && isValidTimeZone(ctx.options.timezone) ? ctx.options.timezone : "UTC";
      const text = await buildReport(gw, { projectId: m.projectId, today: localDate(tz, deps.now()) });
      return message(text ?? "Nothing to report: this project shows no items from public repositories.");
    }
    return scheduleCommand(deps, ctx, "report");
  },
};

function optionalRepo(ctx: CommandContext): string | null {
  return typeof ctx.options.repo === "string" && ctx.options.repo.trim() ? ctx.options.repo.trim() : null;
}

/** /standup on|off and /report on|off: one schedule per channel and kind, run as the person who set it (D22). */
async function scheduleCommand(deps: DiscordDeps, ctx: CommandContext, kind: "standup" | "report"): Promise<Message> {
  const label = kind === "standup" ? "Standup" : "Report";
  if (ctx.subcommand === "off") {
    const existing = (await deps.store.schedulesForChannel(ctx.channelId)).filter((s) => s.kind === kind);
    for (const s of existing) await deps.store.deleteSchedule(s.id);
    return message(existing.length ? `${label} turned off for this channel.` : `This channel has no ${kind} scheduled.`);
  }
  if (ctx.subcommand !== "on") return message(`Unknown subcommand for /${kind}.`);
  if (!ctx.guildId) throw new UserFacingError("Run this in a server channel.");
  const localTime = String(ctx.options.time ?? "").trim();
  const timezone = String(ctx.options.timezone ?? "").trim();
  if (!parseLocalTime(localTime)) throw new UserFacingError("Give the time as HH:MM in 24-hour form, for example 09:30.");
  if (!isValidTimeZone(timezone)) throw new UserFacingError("Give an IANA time zone, for example Europe/London or America/New_York.");
  const project = await deps.store.getChannelProject(ctx.channelId);
  const repos = await deps.store.reposForChannel(ctx.channelId);
  if (kind === "report" && !project) throw new UserFacingError("Reports need a project. Run `/project use` first.");
  if (!project && repos.length === 0) throw new UserFacingError("Connect a project (`/project use`) or a repository (`/repo use`) first.");
  const { githubId } = await actingGateways(deps, ctx);
  const now = deps.now();
  const next = nextRunAt(localTime, timezone, now);
  await deps.store.upsertSchedule({
    id: scheduleId(kind, ctx.channelId),
    channelId: ctx.channelId,
    kind,
    localTime,
    timezone,
    createdBy: githubId,
    enabled: true,
    nextRunAt: next,
    lastRunAt: null,
    disabledReason: null,
  });
  return message(
    `${label} scheduled every day at ${localTime} (${timezone}), first on <t:${Math.floor(next / 1000)}:F>. ` +
      "It runs as you and shows only public repositories. Unlinking turns it off.",
  );
}


/** Runs one slash command (after the router has checked permissions). */
export async function runCommand(deps: DiscordDeps, ctx: CommandContext): Promise<Message> {
  const fn = commands[ctx.command];
  if (!fn) return message(`Unknown command \`${ctx.command}\`.`);
  try {
    return await fn(deps, ctx);
  } catch (err) {
    return message(errorMessage(err));
  }
}

/** Autocomplete for /promote's `item` option, from the cache only (no GitHub call while Discord waits). */
export async function autocompleteChoices(deps: DiscordDeps, ctx: CommandContext, focused: string): Promise<Choice[]> {
  if (ctx.command !== "promote" || focused !== "item") return [];
  const m = await deps.store.getChannelProject(ctx.channelId);
  const githubId = await deps.store.githubIdForDiscord(ctx.discordUserId);
  if (!m || githubId === null) return [];
  const hit = choiceCache.get(choiceKey(githubId, m.projectId));
  if (!hit || deps.now() - hit.at > CHOICE_TTL_MS) return [];
  const q = String(ctx.options.item ?? "").toLowerCase();
  return hit.choices.filter((c) => c.name.toLowerCase().includes(q)).slice(0, CHOICE_LIMIT);
}

