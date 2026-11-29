import { ApplicationCommandType, ContextMenuCommandBuilder, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { START_DISCUSSION_COMMAND } from "./discussion-actions";

/**
 * Command definitions. Register them with `npm run register -w @open-project/discord` (scripts/register.ts).
 * /project use|unuse and /repo use|unuse change a channel's mapping and need Manage Channels. Discord applies
 * default member permissions to a whole command, not to one subcommand, so for those the check runs on the
 * interaction (interactions.ts) and the descriptions state the requirement. /standup and /report need Manage
 * Channels for every subcommand, so they also carry default_member_permissions (DESIGN.md 8, rule 8), and the
 * interaction check still runs because a server can override that default.
 */
const repoOption = (o: import("discord.js").SlashCommandStringOption) =>
  o.setName("repo").setDescription("Repository (owner/name), when this channel tracks several").setMaxLength(140);

export const commandDefinitions = [
  new SlashCommandBuilder().setName("link").setDescription("Connect your Discord account to your GitHub account"),

  new SlashCommandBuilder()
    .setName("unlink")
    .setDescription("Disconnect your Discord account from GitHub; channels you connected stop showing titles"),

  new SlashCommandBuilder()
    .setName("project")
    .setDescription("Connect this channel to a GitHub Project")
    .addSubcommand((s) =>
      s
        .setName("use")
        .setDescription("Track a GitHub Project in this channel (needs Manage Channels)")
        .addStringOption((o) => o.setName("owner").setDescription("Org or user that owns the project").setRequired(true))
        .addIntegerOption((o) => o.setName("number").setDescription("Project number from its URL").setRequired(true).setMinValue(1)),
    )
    .addSubcommand((s) => s.setName("unuse").setDescription("Stop tracking a project in this channel (needs Manage Channels)"))
    .addSubcommand((s) => s.setName("show").setDescription("Show which project this channel tracks")),

  new SlashCommandBuilder()
    .setName("draft")
    .setDescription("Add a draft issue to this channel's project")
    .addStringOption((o) => o.setName("title").setDescription("Title").setRequired(true).setMaxLength(256))
    .addStringOption((o) => o.setName("body").setDescription("Description (markdown)")),

  new SlashCommandBuilder().setName("board").setDescription("Show this channel's project board"),

  new SlashCommandBuilder()
    .setName("promote")
    .setDescription("Promote a draft into a real issue")
    .addStringOption((o) => o.setName("item").setDescription("Draft to promote").setRequired(true).setAutocomplete(true))
    .addStringOption((o) => o.setName("repo").setDescription("Target repository, owner/name").setRequired(true)),

  new SlashCommandBuilder()
    .setName("repo")
    .setDescription("Connect this channel to GitHub repositories (pull request notices, polls, discussions)")
    .addSubcommand((s) =>
      s
        .setName("use")
        .setDescription("Track a repository in this channel (needs Manage Channels)")
        .addStringOption((o) => o.setName("repo").setDescription("Repository, owner/name").setRequired(true).setMaxLength(140))
        .addStringOption((o) => o.setName("category").setDescription("Default discussion category name").setMaxLength(100)),
    )
    .addSubcommand((s) =>
      s
        .setName("unuse")
        .setDescription("Stop tracking a repository in this channel (needs Manage Channels)")
        .addStringOption((o) => o.setName("repo").setDescription("Repository, owner/name").setRequired(true).setMaxLength(140)),
    )
    .addSubcommand((s) => s.setName("list").setDescription("Show which repositories this channel tracks")),

  new SlashCommandBuilder()
    .setName("discussion")
    .setDescription("GitHub Discussions in this channel's repository")
    .addSubcommand((s) =>
      s
        .setName("show")
        .setDescription("Show a discussion and vote on its poll (only you see the reply)")
        .addIntegerOption((o) => o.setName("number").setDescription("Discussion number").setRequired(true).setMinValue(1))
        .addStringOption(repoOption),
    ),

  new SlashCommandBuilder()
    .setName("pr")
    .setDescription("Pull requests in this channel's repository")
    .addSubcommand((s) => s.setName("list").setDescription("List open pull requests (only you see the reply)").addStringOption(repoOption))
    .addSubcommand((s) =>
      s
        .setName("show")
        .setDescription("Show a pull request with approve, request changes and merge (only you see the reply)")
        .addIntegerOption((o) => o.setName("number").setDescription("Pull request number").setRequired(true).setMinValue(1))
        .addStringOption(repoOption),
    ),

  new SlashCommandBuilder()
    .setName("standup")
    .setDescription("Daily standup in this channel, public repositories only (needs Manage Channels)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addSubcommand((s) =>
      s
        .setName("on")
        .setDescription("Post a standup every day at a local time; it runs as you")
        .addStringOption((o) => o.setName("time").setDescription("Local time, HH:MM (24-hour)").setRequired(true).setMinLength(5).setMaxLength(5))
        .addStringOption((o) => o.setName("timezone").setDescription("IANA time zone, for example Europe/London").setRequired(true).setMaxLength(64)),
    )
    .addSubcommand((s) => s.setName("off").setDescription("Stop this channel's standup")),

  new SlashCommandBuilder()
    .setName("report")
    .setDescription("Status counts and iteration progress, public repositories only (needs Manage Channels)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addSubcommand((s) =>
      s
        .setName("on")
        .setDescription("Post a report every day at a local time; it runs as you")
        .addStringOption((o) => o.setName("time").setDescription("Local time, HH:MM (24-hour)").setRequired(true).setMinLength(5).setMaxLength(5))
        .addStringOption((o) => o.setName("timezone").setDescription("IANA time zone, for example Europe/London").setRequired(true).setMaxLength(64)),
    )
    .addSubcommand((s) => s.setName("off").setDescription("Stop this channel's report"))
    .addSubcommand((s) =>
      s
        .setName("now")
        .setDescription("Show the report now (only you see it)")
        .addStringOption((o) => o.setName("timezone").setDescription("IANA time zone for today's date (default UTC)").setMaxLength(64)),
    ),

  // Message context menu (DESIGN.md 3.9). Its name is what people see in the Apps menu; at most 32 characters.
  new ContextMenuCommandBuilder().setName(START_DISCUSSION_COMMAND).setType(ApplicationCommandType.Message),
].map((c) => c.toJSON());
