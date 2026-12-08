import type { TrackerProvider } from "@open-project/store";
import type { FastifyInstance } from "fastify";
import type { ApiOptions } from "./shared";

/** What this server has set up, so the checklist shows only steps a person can take here. */
export interface SetupFeatures {
  /** The Discord bot is connected. */
  discord: boolean;
  /** SLACK_SIGNING_SECRET is set. */
  slack: boolean;
  /** Trackers a person can link themselves to (by signing in, or by a code for the bridge). */
  trackers: TrackerProvider[];
  /** VAPID keys are set. */
  push: boolean;
  /** https://github.com/apps/<slug>/installations/new, when GITHUB_APP_SLUG is set. */
  appInstallUrl: string | null;
}

const MAX_ACCOUNTS = 25;

/**
 * The signed-in person's setup checklist: whether the GitHub App is on their own account and on each organization
 * they belong to, and which of Discord, Slack, Teams, trackers and push notifications they have linked. Steps the
 * server hasn't set up are reported as unavailable. Accounts are read as the person (ADR 0003); nothing is stored.
 */
export async function setupRoutes(app: FastifyInstance, opts: ApiOptions & { features?: SetupFeatures }) {
  const features: SetupFeatures = opts.features ?? { discord: false, slack: false, trackers: [], push: false, appInstallUrl: null };

  app.get("/api/me/setup", async (req) => {
    const githubId = req.githubId!;
    const gw = await opts.github.forUser(githubId);
    const accounts = await gw.account.viewerAccounts(MAX_ACCOUNTS);
    const installed = await Promise.all(accounts.map((a) => opts.github.installationIdForOwner(a.login).then((id) => id !== null)));
    const [discordLinked, chat, trackers, devices] = await Promise.all([
      opts.store.hasDiscordLink(githubId),
      opts.store.chatIdentitiesFor(githubId),
      opts.store.trackerAccountsForGithubId(githubId),
      opts.store.pushDevices(githubId),
    ]);
    return {
      accounts: accounts.map((a, i) => ({ login: a.login, kind: a.kind, installed: installed[i] })),
      appInstallUrl: features.appInstallUrl,
      discord: { available: features.discord, linked: discordLinked },
      slack: { available: features.slack, linked: chat.some((c) => c.platform === "slack") },
      // Teams needs nothing on the server: a team owner adds an endpoint in the web app.
      teams: { available: true, linked: chat.some((c) => c.platform === "teams") },
      trackers: features.trackers.map((provider) => ({ provider, linked: trackers.some((t) => t.provider === provider) })),
      push: { available: features.push, devices: devices.length },
    };
  });
}
