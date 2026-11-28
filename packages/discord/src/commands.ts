import { SlashCommandBuilder } from "discord.js";

/** Slash command definitions. Register them with `npm run discord:register`. */
export const commandDefinitions = [
  new SlashCommandBuilder().setName("link").setDescription("Connect your Discord account to your GitHub account"),

  new SlashCommandBuilder()
    .setName("project")
    .setDescription("Connect this channel to a GitHub Project")
    .addSubcommand((s) =>
      s
        .setName("use")
        .setDescription("Track a GitHub Project in this channel")
        .addStringOption((o) => o.setName("owner").setDescription("Org or user that owns the project").setRequired(true))
        .addIntegerOption((o) => o.setName("number").setDescription("Project number from its URL").setRequired(true).setMinValue(1)),
    )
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
].map((c) => c.toJSON());
