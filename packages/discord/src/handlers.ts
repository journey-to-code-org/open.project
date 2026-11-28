import { itemTitle, NotFoundError, toBoard, type ProjectGateway, type ProjectItem } from "@open-project/core";
import type { Store } from "@open-project/store";

export interface DiscordDeps {
  store: Store;
  /** A gateway that acts as the linked GitHub user, so GitHub enforces their permissions (ADR 0003). */
  gatewayForGithubUser(githubId: number): Promise<ProjectGateway>;
  installationIdForOwner(owner: string): Promise<number | null>;
  publicUrl: string;
}

export interface CommandContext {
  discordUserId: string;
  channelId: string;
  guildId: string | null;
  command: string;
  subcommand?: string | null;
  options: Record<string, string | number | boolean | undefined>;
}

export interface Reply {
  content: string;
  ephemeral?: boolean;
}

export interface Choice {
  name: string;
  value: string;
}

const LINK_TTL_MS = 10 * 60_000;
const DISCORD_LIMIT = 2000;

class UserFacingError extends Error {}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function describeItem(item: ProjectItem): string {
  const c = item.content;
  if (c.type === "DRAFT_ISSUE") return `📝 ${c.title}`;
  if (c.type === "REDACTED") return "🔒 (no access)";
  const icon = c.type === "PULL_REQUEST" ? "🔀" : c.state === "CLOSED" ? "✅" : "🟢";
  return `${icon} [${c.repository}#${c.number}](<${c.url}>) ${c.title}`;
}

export function createHandlers(deps: DiscordDeps) {
  async function actingGateway(ctx: CommandContext): Promise<{ gw: ProjectGateway; githubId: number }> {
    const githubId = await deps.store.githubIdForDiscord(ctx.discordUserId);
    if (githubId === null) throw new UserFacingError("Link your GitHub account first with `/link`.");
    return { gw: await deps.gatewayForGithubUser(githubId), githubId };
  }

  async function channelProject(ctx: CommandContext) {
    const m = await deps.store.getChannelProject(ctx.channelId);
    if (!m) throw new UserFacingError("This channel isn't connected to a project yet. Run `/project use`.");
    return m;
  }

  const commands: Record<string, (ctx: CommandContext) => Promise<Reply>> = {
    async link(ctx) {
      const code = await deps.store.createLinkCode(ctx.discordUserId, LINK_TTL_MS);
      return {
        ephemeral: true,
        content: `Connect your GitHub account (link expires in 10 minutes):\n${deps.publicUrl}/auth/github/login?link=${encodeURIComponent(code)}`,
      };
    },

    async project(ctx) {
      if (ctx.subcommand === "use") {
        if (!ctx.guildId) throw new UserFacingError("Run this in a server channel.");
        const owner = String(ctx.options.owner ?? "").trim();
        const number = Number(ctx.options.number);
        const { gw, githubId } = await actingGateway(ctx);
        // Reading the project as the user proves they can see it before we wire up the channel.
        const projectId = await gw.findProjectId(owner, number);
        const project = await gw.getProject(projectId);
        const installationId = await deps.installationIdForOwner(project.owner);
        await deps.store.setChannelProject({
          channelId: ctx.channelId,
          guildId: ctx.guildId,
          projectId,
          owner: project.owner,
          installationId,
          linkedBy: githubId,
        });
        const warn = installationId
          ? ""
          : `\n⚠️ open.project isn't installed on **${project.owner}**, so this channel won't get live updates until it is.`;
        return { content: `This channel now tracks **${project.title}** (<${project.url}>).${warn}` };
      }
      const m = await channelProject(ctx);
      const { gw } = await actingGateway(ctx);
      const p = await gw.getProject(m.projectId);
      return { ephemeral: true, content: `This channel tracks **${p.title}** (<${p.url}>) — ${p.items.length} items.` };
    },

    async draft(ctx) {
      const m = await channelProject(ctx);
      const { gw } = await actingGateway(ctx);
      const title = String(ctx.options.title ?? "");
      const body = typeof ctx.options.body === "string" ? ctx.options.body : "";
      const item = await gw.createDraft(m.projectId, title, body);
      return { content: `Added draft ${describeItem(item)}` };
    },

    async board(ctx) {
      const m = await channelProject(ctx);
      const { gw } = await actingGateway(ctx);
      const project = await gw.getProject(m.projectId);
      const lines = [`**${project.title}** — <${project.url}>`];
      for (const col of toBoard(project)) {
        if (!col.option && col.items.length === 0) continue;
        lines.push(`\n__${col.option?.name ?? "No status"}__ (${col.items.length})`);
        for (const item of col.items.slice(0, 10)) lines.push(`• ${describeItem(item)}`);
        if (col.items.length > 10) lines.push(`• …and ${col.items.length - 10} more`);
      }
      return { content: clip(lines.join("\n"), DISCORD_LIMIT) };
    },

    async promote(ctx) {
      await channelProject(ctx);
      const { gw } = await actingGateway(ctx);
      const item = await gw.promoteDraft(String(ctx.options.item), String(ctx.options.repo ?? ""));
      return { content: `Promoted to issue ${describeItem(item)}` };
    },
  };

  async function handle(ctx: CommandContext): Promise<Reply> {
    const fn = commands[ctx.command];
    if (!fn) return { ephemeral: true, content: `Unknown command \`${ctx.command}\`.` };
    try {
      return await fn(ctx);
    } catch (err) {
      return { ephemeral: true, content: errorMessage(err) };
    }
  }

  /** Autocomplete for /promote's `item` option: drafts in the channel's project matching what's typed. */
  async function autocomplete(ctx: CommandContext, focused: string): Promise<Choice[]> {
    if (ctx.command !== "promote" || focused !== "item") return [];
    try {
      const m = await deps.store.getChannelProject(ctx.channelId);
      const githubId = await deps.store.githubIdForDiscord(ctx.discordUserId);
      if (!m || githubId === null) return [];
      const gw = await deps.gatewayForGithubUser(githubId);
      const q = String(ctx.options.item ?? "").toLowerCase();
      return (await gw.getProject(m.projectId)).items
        .filter((i) => i.content.type === "DRAFT_ISSUE" && itemTitle(i).toLowerCase().includes(q))
        .slice(0, 25)
        .map((i) => ({ name: clip(itemTitle(i), 100), value: i.id }));
    } catch {
      return [];
    }
  }

  return { handle, autocomplete, commandNames: Object.keys(commands) };
}

function errorMessage(err: unknown): string {
  if (err instanceof UserFacingError || err instanceof NotFoundError) return err.message;
  if (err instanceof Error && err.name === "ReauthRequired") return "Your GitHub link has expired. Run `/link` again.";
  if (err instanceof Error && /title|owner\/name/.test(err.message)) return err.message;
  console.error(err);
  return "Something went wrong talking to GitHub. Try again in a moment.";
}
