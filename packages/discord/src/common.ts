// Helpers shared by the Discord handlers: text safety, the visibility warning, error text, and the lookups
// every action starts with (the clicker's GitHub link and the channel's repository mappings).
import {
  DiscussionsDisabledError,
  GateFailedError,
  HeadMovedError,
  NotFoundError,
  type ActingGateways,
  type ProjectItem,
  type RepoGateConfig,
} from "@open-project/core";
import type { ChannelRepo, Store } from "@open-project/store";

/** Discord's message limit. */
export const DISCORD_LIMIT = 2000;

/** Shown to the person when something they did cannot be done. The message is safe to show. */
export class UserFacingError extends Error {}

export function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/**
 * Makes GitHub text safe inside a Discord message (DESIGN.md 8, rule 24). Mentions are broken with a zero-width
 * space, so "@everyone" and "<@123>" render as text even if allowed_mentions were lost, and markdown control
 * characters are escaped, so a title cannot add masked links, spoilers or code blocks.
 */
export function escapeText(s: string): string {
  return s
    .replace(/[\\*_~`|>[\]]/g, (c) => `\\${c}`)
    .replace(/@(everyone|here)/gi, "@​$1")
    .replace(/<(?=[@#&:at])/g, "<​")
    .replace(/[\r\n]+/g, " ");
}

/** One item as a Discord line. Titles are escaped (rule 24); the URL is GitHub's. */
export function describeItem(item: ProjectItem): string {
  const c = item.content;
  if (c.type === "DRAFT_ISSUE") return `📝 ${escapeText(c.title)}`;
  if (c.type === "REDACTED") return "🔒 (no access)";
  const icon = c.type === "PULL_REQUEST" ? "🔀" : c.state === "CLOSED" ? "✅" : "🟢";
  return `${icon} [${escapeText(c.repository)}#${c.number}](<${c.url}>) ${escapeText(c.title)}`;
}

/** The Discord form of the web's VisibilityWarning (DESIGN.md 4.8, rule 6). Only PUBLIC repositories get it. */
export function visibilityWarning(visibility: string | null, repository: string, action: string): string {
  if (visibility !== "PUBLIC") return "";
  return `⚠️ **${escapeText(repository)} is public.** ${action} will be visible to anyone on the internet.`;
}

export function ephemeralMessage(content: string, extra: { components?: import("./interactions").ActionRow[] } = {}) {
  return { type: "message" as const, content: clip(content, DISCORD_LIMIT), ephemeral: true, ...extra };
}

/** The clicker's linked GitHub id, or a UserFacingError that tells them to /link. */
export async function linkedGithubId(store: Store, discordUserId: string): Promise<number> {
  const githubId = await store.githubIdForDiscord(discordUserId);
  if (githubId === null) throw new UserFacingError("Link your GitHub account first with `/link`.");
  return githubId;
}

export async function actingAs(deps: { store: Store; forUser(githubId: number): Promise<ActingGateways> }, discordUserId: string) {
  const githubId = await linkedGithubId(deps.store, discordUserId);
  return { githubId, gw: await deps.forUser(githubId) };
}

export function splitRepo(fullName: string): { owner: string; name: string } | null {
  const [owner, name, ...rest] = fullName.split("/");
  if (!owner || !name || rest.length) return null;
  return { owner, name };
}

/**
 * The channel's repository mapping to act on. `requested` (owner/name) picks one when the channel maps several;
 * otherwise a single mapping is used and several mappings ask for the option.
 */
export async function channelRepoFor(store: Store, channelId: string, requested?: string | null): Promise<ChannelRepo> {
  const repos = await store.reposForChannel(channelId);
  if (repos.length === 0) throw new UserFacingError("This channel isn't connected to a repository. Run `/repo use` first.");
  if (requested) {
    const hit = repos.find((r) => r.repositoryFullName.toLowerCase() === requested.trim().toLowerCase());
    if (!hit) throw new UserFacingError(`This channel isn't connected to ${requested.trim()}. Run \`/repo list\` to see its repositories.`);
    return hit;
  }
  if (repos.length > 1) {
    // Names are not listed here: a private repository's name is private (D31). /repo list shows the readable ones.
    throw new UserFacingError("This channel tracks several repositories. Pick one with the `repo` option; `/repo list` shows the ones you can read.");
  }
  return repos[0]!;
}

/** The mapping for one repository node id in this channel, or null. */
export async function channelRepoByNode(store: Store, channelId: string, repositoryNodeId: string): Promise<ChannelRepo | null> {
  return (await store.reposForChannel(channelId)).find((r) => r.repositoryNodeId === repositoryNodeId) ?? null;
}

export function gateConfigFor(configs: RepoGateConfig[] | undefined, repository: string): RepoGateConfig | null {
  return (configs ?? []).find((c) => c.repository.toLowerCase() === repository.toLowerCase()) ?? null;
}

/** "o/r" from a pull request or discussion URL on github.com, or null. */
export function repositoryFromUrl(url: string): string | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(?:pull|issues|discussions)\/\d+$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Fixed text for a failure. Raw GitHub messages are never shown, except the typed errors that carry safe text. */
export function errorMessage(err: unknown): string {
  if (err instanceof UserFacingError || err instanceof NotFoundError) return err.message;
  if (err instanceof DiscussionsDisabledError) return "Discussions are not enabled on this repository.";
  if (err instanceof HeadMovedError) return "The pull request changed after it was shown. Look at it again before acting.";
  if (err instanceof GateFailedError) return err.message;
  if (err instanceof Error && err.name === "ReauthRequired") return "Your GitHub sign-in has expired. Sign in to open.project on the web again, then retry.";
  console.error("discord action failed", err instanceof Error ? err.name : "Error");
  return "Something went wrong talking to GitHub. Try again in a moment.";
}

export function isReauth(err: unknown): boolean {
  return err instanceof Error && err.name === "ReauthRequired";
}
