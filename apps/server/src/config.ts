import { readFileSync } from "node:fs";
import { parseRepoGates, type RepoGateConfig } from "@open-project/core";
import {
  checkBridgeOutboundUrl,
  parseTrackerRoutes,
  type BridgeConfig,
  type JiraConfig,
  type LinearConfig,
  type OAuthConfig,
  type TrackerRoute,
} from "@open-project/tracker";

export interface Config {
  port: number;
  publicUrl: string;
  webUrl: string;
  sessionSecret: string;
  tokenEncryptionKey: string;
  /** Tried on open after the current key, so the key can rotate (DESIGN.md 2.10). */
  tokenEncryptionKeyPrevious: string | null;
  databaseUrl: string | null;
  /** Parsed REPO_GATES (DESIGN.md 5.4). A malformed value throws at boot (default-deny, rule 28). */
  repoGates: RepoGateConfig[];
  reconcileIntervalHours: number;
  deliveryRetentionDays: number;
  outboxMaxAttempts: number;
  github: {
    appId: string;
    privateKey: string;
    clientId: string;
    clientSecret: string;
    webhookSecret: string;
    /** GITHUB_APP_SLUG, optional: the App's name in its github.com URL, for the setup checklist's install link. */
    appSlug: string | null;
  };
  discord: { token: string; applicationId: string } | null;
  /**
   * Web Push (ADR 0015): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT (a mailto: or https: contact), all three
   * or none. None turns personal notifications off. Make a key pair with `npx web-push generate-vapid-keys`.
   */
  push: { publicKey: string; privateKey: string; subject: string } | null;
  /** SLACK_SIGNING_SECRET: turns on inbound Slack slash commands (D18). Null leaves the route answering 404. */
  slackSigningSecret: string | null;
  /**
   * Tracker integrations (ADR 0012). Each provider's variables are all-or-nothing: setting one of a group requires the rest.
   */
  tracker: {
    jira: JiraConfig | null;
    linear: LinearConfig | null;
    /** The generic webhook bridge (ADR 0012, B-e). On only when both BRIDGE_SECRET and BRIDGE_OUTBOUND_URL are set. */
    bridge: BridgeConfig | null;
    /**
     * The sign-in clients that prove a Jira or Linear account (ADR 0012, D52). Jira uses the Atlassian application
     * (ATLASSIAN_CLIENT_ID and ATLASSIAN_CLIENT_SECRET); Linear uses LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET. Null when
     * the pair is not set, and then that tracker's creators are told linking is not set up.
     */
    oauth: { jira: OAuthConfig | null; linear: OAuthConfig | null };
    /** Parsed TRACKER_ROUTES (default-deny). A malformed route, or one for a provider that is not set up, throws at boot. */
    routes: TrackerRoute[];
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return v;
}

/** The variables of each tracker group. Each group is all-or-nothing: see requireGroup. */
const JIRA_VARS = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN", "JIRA_WEBHOOK_SECRET"] as const;
const LINEAR_VARS = ["LINEAR_API_KEY", "LINEAR_WEBHOOK_SECRET"] as const;
const ATLASSIAN_OAUTH_VARS = ["ATLASSIAN_CLIENT_ID", "ATLASSIAN_CLIENT_SECRET"] as const;
const LINEAR_OAUTH_VARS = ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET"] as const;

/**
 * An all-or-nothing group of variables. Returns false when none of them is set, so the feature is off. When any one is
 * set, every one is required: the first missing one throws, naming it, so a half-configured tracker never starts.
 */
function requireGroup(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  if (!names.some((name) => env[name]?.trim())) return false;
  for (const name of names) required(env, name);
  return true;
}

/** A positive number from an env var, or the default when unset. Anything else throws. */
function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number (got "${raw}")`);
  return n;
}

/** Node's largest timer delay is 2^31-1 ms; a longer interval would fire every 1 ms. 596 hours fit. */
const MAX_RECONCILE_HOURS = Math.floor(2_147_483_647 / 3_600_000);

function atMost(n: number, max: number, name: string): number {
  if (n > max) throw new Error(`${name} must be at most ${max} (got ${n})`);
  return n;
}

/** The shortest SESSION_SECRET. The session cookies are signed with it, so a short one can be guessed (R3-config). */
const SESSION_SECRET_MIN_LENGTH = 32;

/** The session secret after trimming, at least 32 characters. The error names the rule and never repeats the value. */
function sessionSecretFrom(env: NodeJS.ProcessEnv): string {
  const secret = required(env, "SESSION_SECRET");
  if (secret.length < SESSION_SECRET_MIN_LENGTH) {
    throw new Error("SESSION_SECRET must be at least 32 characters (run: openssl rand -hex 32)");
  }
  return secret;
}

/**
 * The hosts a development server runs on: localhost, the IPv6 loopback [::1] (URL.hostname keeps the brackets), and any
 * 127.x.x.x address. Both checks below use this one test (R5-loopback).
 */
function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/** A loopback host, as isLoopbackHost decides. A URL that does not parse is not loopback. */
function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** https, or plain http to a loopback host for development. Anything else cannot serve a sign-in redirect. */
function isSecureOrLoopback(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
  const privateKey = keyPath ? readFileSync(keyPath, "utf8") : required(env, "GITHUB_APP_PRIVATE_KEY").replace(/\\n/g, "\n");
  const publicUrl = (env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, "");
  const databaseUrl = env.DATABASE_URL?.trim() || null;
  if (env.NODE_ENV === "production" && !databaseUrl) {
    throw new Error("DATABASE_URL is required when NODE_ENV is production (sessions, outbox and link codes need Postgres)");
  }
  // A production server is reached at its public address. A loopback address there would send sign-in redirects nowhere.
  if (env.NODE_ENV === "production" && isLoopbackUrl(publicUrl)) {
    throw new Error("PUBLIC_URL must not be localhost in production");
  }
  // Jira is on when all four of its variables are set, Linear when both of its are. Setting any one of a group
  // requires the rest, and the error names the first missing variable (see requireGroup).
  const jira: JiraConfig | null = requireGroup(env, JIRA_VARS)
    ? {
        baseUrl: required(env, "JIRA_BASE_URL").replace(/\/$/, ""),
        email: required(env, "JIRA_EMAIL"),
        apiToken: required(env, "JIRA_API_TOKEN"),
        webhookSecret: required(env, "JIRA_WEBHOOK_SECRET"),
        accountId: env.JIRA_ACCOUNT_ID?.trim() || null,
      }
    : null;
  const linear: LinearConfig | null = requireGroup(env, LINEAR_VARS)
    ? { apiKey: required(env, "LINEAR_API_KEY"), webhookSecret: required(env, "LINEAR_WEBHOOK_SECRET") }
    : null;
  // The sign-in clients (ADR 0012, D52) are separate from the adapters: a tracker can sign people in with no adapter.
  const oauthJira: OAuthConfig | null = requireGroup(env, ATLASSIAN_OAUTH_VARS)
    ? { clientId: required(env, "ATLASSIAN_CLIENT_ID"), clientSecret: required(env, "ATLASSIAN_CLIENT_SECRET") }
    : null;
  const oauthLinear: OAuthConfig | null = requireGroup(env, LINEAR_OAUTH_VARS)
    ? { clientId: required(env, "LINEAR_CLIENT_ID"), clientSecret: required(env, "LINEAR_CLIENT_SECRET") }
    : null;
  // The tracker sign-in redirects the browser to <PUBLIC_URL>/auth/tracker/callback, so the tracker's sign-in can only
  // work over https (or on localhost for development). Failing here is better than a 500 after the GitHub session is set.
  if ((oauthJira || oauthLinear) && !isSecureOrLoopback(publicUrl)) {
    throw new Error("PUBLIC_URL must be an https URL when ATLASSIAN_CLIENT_ID or LINEAR_CLIENT_ID is set (the tracker sign-in redirects there)");
  }
  // The bridge is on only when its secret and its outbound URL are both set. Setting one alone fails here, naming the other.
  const bridge: BridgeConfig | null =
    env.BRIDGE_SECRET?.trim() || env.BRIDGE_OUTBOUND_URL?.trim()
      ? {
          secret: required(env, "BRIDGE_SECRET"),
          outboundUrl: bridgeOutboundUrl(required(env, "BRIDGE_OUTBOUND_URL")),
        }
      : null;
  return {
    port: Number(env.PORT ?? 3000),
    publicUrl,
    webUrl: (env.WEB_URL ?? publicUrl).replace(/\/$/, ""),
    sessionSecret: sessionSecretFrom(env),
    tokenEncryptionKey: required(env, "TOKEN_ENCRYPTION_KEY"),
    tokenEncryptionKeyPrevious: env.TOKEN_ENCRYPTION_KEY_PREVIOUS?.trim() || null,
    databaseUrl,
    repoGates: parseRepoGates(env.REPO_GATES),
    reconcileIntervalHours: atMost(positiveNumber(env, "RECONCILE_INTERVAL_HOURS", 6), MAX_RECONCILE_HOURS, "RECONCILE_INTERVAL_HOURS"),
    deliveryRetentionDays: positiveNumber(env, "DELIVERY_RETENTION_DAYS", 14),
    outboxMaxAttempts: positiveNumber(env, "OUTBOX_MAX_ATTEMPTS", 8),
    github: {
      appId: required(env, "GITHUB_APP_ID"),
      privateKey,
      clientId: required(env, "GITHUB_APP_CLIENT_ID"),
      clientSecret: required(env, "GITHUB_APP_CLIENT_SECRET"),
      webhookSecret: required(env, "GITHUB_WEBHOOK_SECRET"),
      appSlug: appSlug(env.GITHUB_APP_SLUG),
    },
    slackSigningSecret: env.SLACK_SIGNING_SECRET?.trim() || null,
    push: pushConfig(env),
    discord: env.DISCORD_TOKEN?.trim()
      ? { token: env.DISCORD_TOKEN.trim(), applicationId: required(env, "DISCORD_APPLICATION_ID") }
      : null,
    tracker: {
      jira,
      linear,
      bridge,
      oauth: { jira: oauthJira, linear: oauthLinear },
      routes: parseTrackerRoutes(env.TRACKER_ROUTES, {
        jira: jira !== null,
        linear: linear !== null,
        bridge: bridge !== null,
      }),
    },
  };
}

/** The bridge's outbound URL: https, or http for localhost and 127.0.0.1 in tests. The error never repeats the URL. */
function bridgeOutboundUrl(raw: string): string {
  try {
    return checkBridgeOutboundUrl(raw);
  } catch {
    throw new Error("BRIDGE_OUTBOUND_URL must be an https URL (http is allowed only for localhost or 127.0.0.1)");
  }
}

/** Web Push settings: all three variables or none (ADR 0015). A URL-safe base64 key of the right length each. */
export function pushConfig(env: NodeJS.ProcessEnv): Config["push"] {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = env.VAPID_SUBJECT?.trim() ?? "";
  if (!publicKey && !privateKey && !subject) return null;
  if (!publicKey || !privateKey || !subject) throw new Error("Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT together, or none of them");
  // An uncompressed P-256 point is 65 bytes (87 base64url characters); the private key is 32 bytes (43).
  if (!/^[A-Za-z0-9_-]{87}$/.test(publicKey)) throw new Error("VAPID_PUBLIC_KEY is not a URL-safe base64 P-256 public key");
  if (!/^[A-Za-z0-9_-]{43}$/.test(privateKey)) throw new Error("VAPID_PRIVATE_KEY is not a URL-safe base64 P-256 private key");
  if (!/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(subject)) throw new Error("VAPID_SUBJECT must be a mailto: address or an https: URL");
  return { publicKey, privateKey, subject };
}

/** GITHUB_APP_SLUG: lower-case letters, digits and dashes, as in https://github.com/apps/<slug>. Absent is fine. */
export function appSlug(value: string | undefined): string | null {
  const slug = value?.trim() ?? "";
  if (!slug) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(slug)) throw new Error("GITHUB_APP_SLUG must be the App's name as in https://github.com/apps/<slug>");
  return slug;
}
