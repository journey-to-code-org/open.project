import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createDraftStore, registerDiscord, startDiscordBot, type DiscordDeps, type DiscordRuntime } from "@open-project/discord";
import { MemoryStore, PostgresStore, TokenCipher, type Store } from "@open-project/store";
import {
  installationSink,
  JobEventProcessor,
  OutboxWorker,
  registeredMappingCheckers,
  registeredTasks,
  registerTask,
  type JobEventSink,
  type Outbox,
  type OutboxJob,
  type OutboxStore,
} from "@open-project/sync";
// Relative imports until @open-project/chat and @open-project/automation are listed in apps/server/package.json
// and linked into node_modules (Needs from Wave 0a / root). The domain routes chat.ts and automation.ts do the same.
import { registerWorkflow, selectWorkflow } from "@open-project/automation";
import { registerChat } from "@open-project/chat";
import { createBridgeAdapter, createJiraAdapter, createLinearAdapter, createTracker } from "@open-project/tracker";
import { buildApp } from "./app";
import { loadConfig } from "./config";
import { GitHub } from "./github";
import { installationLifecycle } from "./installations";
import { LiveFeed } from "./live-feed";
import { createPush, webPushSender } from "./push";
import { startOptional } from "./optional";
import { createSinkResolver } from "./sink-resolver";
import { outboxTask, pruneTask, reconcileTask, startWorker } from "./worker";

const config = loadConfig();
const cipher = new TokenCipher(config.tokenEncryptionKey, config.tokenEncryptionKeyPrevious ?? undefined);
const store: Store = config.databaseUrl ? new PostgresStore(config.databaseUrl, cipher) : new MemoryStore();
if (!config.databaseUrl) console.warn("DATABASE_URL not set: using the in-memory store. Sessions, links and queued jobs vanish on restart.");
const webDist = fileURLToPath(new URL("../../web/dist/", import.meta.url));
if (!existsSync(webDist)) console.warn("apps/web/dist is missing: the server will not serve the web app. Run npm run build.");

const github = new GitHub(config, store);
const feed = new LiveFeed({ access: github, log: console });
const forUser = (id: number) => github.forUser(id);

// ---- Package registration (DESIGN.md 10.4 and 10.5). Each register function adds its worker tasks and mapping
// checkers to the sync registry; the scheduler below runs whatever is registered. ----

// Chat (WP-CHAT): mapping routes, chat:<id> sinks and the chat mapping checker. Always on; with no mappings it
// writes no jobs.
const chat = registerChat({
  store,
  cipher,
  forUser,
  installationIdForOwner: (owner) => github.installationIdForOwner(owner),
  log: console,
});

// Workflows (WP-AUTOMATION): not a sink. The workflow task claims only "workflow" jobs (DESIGN.md 2.11).
registerWorkflow({
  store,
  forUser,
  now: Date.now,
  log: console,
  gates: config.repoGates,
  maxAttempts: config.outboxMaxAttempts,
  jobs: {
    // The store keeps its own copy of the JobEvent shape (subject is a string there), as outboxStore below.
    claim: (o) => store.claimJobs({ ...o, sink: "workflow" }) as Promise<OutboxJob[]>,
    complete: (id) => store.completeJob(id),
    fail: (id, o) => store.failJob(id, o),
  },
});

// Discord (WP-DISCORD): the bot, then registerDiscord, which registers the 30-second schedules task and the
// Discord mapping checker and returns the per-channel sinks (discord:<channelId>).
let bot: Awaited<ReturnType<typeof startDiscordBot>> | null = null;
let discord: DiscordRuntime | null = null;
if (config.discord) {
  const discordDeps: DiscordDeps = {
    store,
    forUser,
    installationIdForOwner: (owner) => github.installationIdForOwner(owner),
    viewerCanRead: (id, repositoryNodeId) => github.viewerCanRead(id, repositoryNodeId),
    publicUrl: config.publicUrl,
    now: Date.now,
    drafts: createDraftStore(),
    repoGates: config.repoGates,
  };
  // Discord is optional: a failed login (revoked token, gateway down) must not take the server down with it.
  // The server then runs without Discord until the next restart; no discord:* jobs are written meanwhile.
  const token = config.discord.token;
  const started = await startOptional("Discord", () => startDiscordBot(token, discordDeps), console);
  if (started) {
    bot = started;
    discord = registerDiscord({
      store,
      forUser,
      send: (channelId, content, components) => started.send(channelId, content, components),
      log: console,
      now: Date.now,
      repoGates: config.repoGates,
    });
    console.log("Discord bot connected");
  }
}

// ---- Tracker integrations (ADR 0012). Built before the resolver, which names its sinks. An adapter exists only when
// its credentials are set; with none, every tracker webhook answers "not configured". ----
const tracker = createTracker({
  store,
  forUser,
  adapters: {
    ...(config.tracker.jira ? { jira: createJiraAdapter(config.tracker.jira) } : {}),
    ...(config.tracker.linear ? { linear: createLinearAdapter(config.tracker.linear) } : {}),
    ...(config.tracker.bridge ? { bridge: createBridgeAdapter(config.tracker.bridge) } : {}),
  },
  routes: config.tracker.routes,
  repoGates: config.repoGates,
  publicUrl: config.publicUrl,
  // How each tracker links a person (ADR 0012, D52): Jira and Linear by signing in to the tracker, the bridge by a
  // one-time code. A tracker with no sign-in client is absent, so its creators are told linking is not set up.
  linking: {
    ...(config.tracker.oauth.jira ? { jira: "oauth" as const } : {}),
    ...(config.tracker.oauth.linear ? { linear: "oauth" as const } : {}),
    ...(config.tracker.bridge ? { bridge: "code" as const } : {}),
  },
  now: Date.now,
  log: console,
});

// ---- Personal push notifications (ADR 0015). Only with VAPID keys; without them no push:<id> job is written. ----
const push = config.push
  ? createPush({
      store,
      forUser,
      send: await webPushSender(config.push),
      publicKey: config.push.publicKey,
      publicUrl: config.publicUrl,
      log: console,
    })
  : null;

// ---- Webhooks into the outbox (DESIGN.md 2.1). The resolver writes one job per channel and a workflow job when a
// rule matches; installation events update the installations table (DESIGN.md 3.2). ----
const resolver = createSinkResolver({
  store,
  discord: discord !== null,
  chat: true,
  selectWorkflow: (event) => selectWorkflow(store, event),
  tracker: { sinkNames: (event) => tracker.sinkNames(event) },
  ...(push ? { push } : {}),
  log: console,
});
const outbox: Outbox = { enqueue: (input) => store.enqueueEvent(input) };
const lifecycle = installationLifecycle(store);
// Mentions name people by login; only open.project's own users' ids go on, and only into push sink names.
const processor = new JobEventProcessor(outbox, console, { resolver, lifecycle, recipients: { idsForLogins: (logins) => store.githubIdsForLogins(logins) } });

// ---- Sinks (ADR 0004: sinks read and show; they never write to GitHub). ----
const outboxStore: OutboxStore = {
  claimJobs: (o) => store.claimJobs(o) as Promise<OutboxJob[]>,
  completeJob: (id) => store.completeJob(id),
  failJob: (id, o) => store.failJob(id, o),
};
// The installation sink re-runs the (idempotent) lifecycle update with retries, so it survives a store blip.
const sinks: JobEventSink[] = [feed, installationSink(lifecycle), tracker.inboundSink];
// Per-channel sinks are built by their packages; a name no package owns fails as SinkNotRegistered and retries.
const resolveSink = (name: string): JobEventSink | null => {
  if (name.startsWith("discord:")) return discord?.sinkFor(name) ?? null;
  if (name.startsWith("chat:")) return chat.sinkFor(name);
  if (name.startsWith("tracker:")) return tracker.sinkFor(name);
  if (name.startsWith("push:")) return push?.sinkFor(name) ?? null;
  return null;
};
const outboxWorker = new OutboxWorker({
  store: outboxStore,
  sinks,
  resolveSink,
  excludeSinks: ["workflow"],
  log: console,
  maxAttempts: config.outboxMaxAttempts,
});

// ---- Platform tasks (DESIGN.md 2.9). Registered like every package task, so a duplicate name fails at boot. ----
registerTask(outboxTask(outboxWorker));
registerTask(
  reconcileTask({
    store,
    feed,
    redeliverFailed: () => github.redeliverFailedDeliveries(),
    checkers: registeredMappingCheckers(),
    intervalMs: config.reconcileIntervalHours * 60 * 60_000,
  }),
);
registerTask(
  pruneTask({
    store,
    retention: { deliveryDays: config.deliveryRetentionDays, doneJobDays: 7, deadJobDays: 30, runDays: 30 },
  }),
);

const worker = startWorker({ tasks: registeredTasks() });
console.log(`worker: ${registeredTasks().map((t) => t.name).join(", ")}; mapping checkers: ${registeredMappingCheckers().length}`);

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
  repoGates: config.repoGates,
  tracker,
  oauth: config.tracker.oauth,
  slackSigningSecret: config.slackSigningSecret,
  push,
  features: {
    discord: discord !== null,
    slack: config.slackSigningSecret !== null,
    // A tracker is linkable when people can link to it: Jira and Linear by signing in, the bridge by a code.
    trackers: [
      ...(config.tracker.jira && config.tracker.oauth.jira ? (["jira"] as const) : []),
      ...(config.tracker.linear && config.tracker.oauth.linear ? (["linear"] as const) : []),
      ...(config.tracker.bridge ? (["bridge"] as const) : []),
    ],
    push: push !== null,
    appInstallUrl: config.github.appSlug ? `https://github.com/apps/${config.github.appSlug}/installations/new` : null,
  },
});
await app.listen({ port: config.port, host: "0.0.0.0" });

// Shutdown order (DESIGN.md 2.9): stop claiming and drain the worker, end live streams, close the server.
let shuttingDown = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await worker.stop();
    feed.closeAll();
    await app.close();
    await bot?.stop();
    await store.close();
    process.exit(0);
  });
}
