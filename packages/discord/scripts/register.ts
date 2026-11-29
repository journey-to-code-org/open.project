// Registers the slash commands and the "Start a discussion from this" message menu with Discord.
// With DISCORD_DEV_GUILD_ID set, commands go to that guild only (they appear at once); otherwise globally.
// The PUT replaces the whole command list, so commands removed from commandDefinitions are removed in Discord.
import { REST, Routes } from "discord.js";
import { commandDefinitions } from "../src/commands";

const token = process.env.DISCORD_TOKEN;
const appId = process.env.DISCORD_APPLICATION_ID;
const guildId = process.env.DISCORD_DEV_GUILD_ID;
if (!token || !appId) {
  console.error("Set DISCORD_TOKEN and DISCORD_APPLICATION_ID");
  process.exit(1);
}

const rest = new REST().setToken(token);
const route = guildId ? Routes.applicationGuildCommands(appId, guildId) : Routes.applicationCommands(appId);
await rest.put(route, { body: commandDefinitions });
console.log(`Registered ${commandDefinitions.length} commands ${guildId ? `to guild ${guildId}` : "globally"}: ${commandDefinitions.map((c) => c.name).join(", ")}`);
