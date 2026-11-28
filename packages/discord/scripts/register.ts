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
console.log(`Registered ${commandDefinitions.length} commands ${guildId ? `to guild ${guildId}` : "globally"}`);
