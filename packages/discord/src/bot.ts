import { Client, Events, GatewayIntentBits, MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import { createHandlers, type CommandContext, type DiscordDeps } from "./handlers";

function toContext(i: ChatInputCommandInteraction | import("discord.js").AutocompleteInteraction): CommandContext {
  const options: CommandContext["options"] = {};
  for (const o of i.options.data.flatMap((d) => (d.options?.length ? d.options : [d]))) {
    if (o.value !== undefined) options[o.name] = o.value as string | number | boolean;
  }
  return {
    discordUserId: i.user.id,
    channelId: i.channelId,
    guildId: i.guildId,
    command: i.commandName,
    subcommand: i.options.getSubcommand(false),
    options,
  };
}

/** Start the Discord bot. Slash commands only, so no privileged intents are needed. */
export async function startDiscordBot(token: string, deps: DiscordDeps) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const handlers = createHandlers(deps);

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) {
        const focused = interaction.options.getFocused(true).name;
        await interaction.respond(await handlers.autocomplete(toContext(interaction), focused));
        return;
      }
      if (!interaction.isChatInputCommand()) return;
      // GitHub calls can exceed Discord's 3s window; defer, then edit.
      const ctx = toContext(interaction);
      const ephemeralUpfront = ctx.command === "link";
      await interaction.deferReply(ephemeralUpfront ? { flags: MessageFlags.Ephemeral } : {});
      const reply = await handlers.handle(ctx);
      if (reply.ephemeral && !ephemeralUpfront) {
        // Errors and private info shouldn't sit in the channel: replace the public placeholder.
        await interaction.deleteReply();
        await interaction.followUp({ content: reply.content, flags: MessageFlags.Ephemeral });
      } else {
        await interaction.editReply(reply.content);
      }
    } catch (err) {
      console.error("discord interaction failed", err);
    }
  });

  await client.login(token);
  return {
    client,
    async send(channelId: string, content: string) {
      const channel = await client.channels.fetch(channelId);
      if (channel?.isSendable()) await channel.send({ content, allowedMentions: { parse: [] } });
    },
    async stop() {
      await client.destroy();
    },
  };
}
