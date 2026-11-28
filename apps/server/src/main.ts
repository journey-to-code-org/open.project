import { discordNotifier, startDiscordBot } from "@open-project/discord";
import { MemoryStore, PostgresStore, TokenCipher, type Store } from "@open-project/store";
import { EventProcessor } from "@open-project/sync";
import { buildApp } from "./app";
import { loadConfig } from "./config";
import { GitHub } from "./github";
import { LiveFeed } from "./live-feed";

const config = loadConfig();
const cipher = new TokenCipher(config.tokenEncryptionKey);
const store: Store = config.databaseUrl ? new PostgresStore(config.databaseUrl, cipher) : new MemoryStore();
if (!config.databaseUrl) console.warn("DATABASE_URL not set: using the in-memory store. Sessions and links vanish on restart.");

const github = new GitHub(config, store);
const feed = new LiveFeed();
const processor = new EventProcessor(store).use(feed);

let bot: Awaited<ReturnType<typeof startDiscordBot>> | null = null;
if (config.discord) {
  bot = await startDiscordBot(config.discord.token, {
    store,
    gatewayForGithubUser: (id) => github.gatewayForUser(id),
    installationIdForOwner: (owner) => github.installationIdForOwner(owner),
    publicUrl: config.publicUrl,
  });
  const send = bot.send;
  processor.use(discordNotifier({ store, send, gatewayForInstallation: (id) => github.gatewayForInstallation(id) }));
  console.log("Discord bot connected");
}

const app = await buildApp({
  store,
  github,
  processor,
  feed,
  sessionSecret: config.sessionSecret,
  webhookSecret: config.github.webhookSecret,
  webUrl: config.webUrl,
  publicUrl: config.publicUrl,
  logger: true,
});
await app.listen({ port: config.port, host: "0.0.0.0" });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    await app.close();
    await bot?.stop();
    await store.close();
    process.exit(0);
  });
}
