// Railway Infrastructure as Code for open.project (docs/deploy-railway.md).
//
//   railway link            # pick the Railway project and environment
//   railway config plan     # shows what would change; read it before applying
//   railway config apply
//
// One web service built from the repository's Dockerfile, and one Postgres. The service runs one replica: the live
// feed keeps its subscribers in memory, so a second replica would miss events (decision N5, D11).
//
// No secret is written here. Every secret and optional setting is preserve(): Railway keeps the value set in the
// dashboard (or with `railway variables set`), and this file only says the variable belongs to the service. Set the
// required ones before the first deploy; the server stops at boot and names any that is missing.
import { defineRailway, github, postgres, preserve, service } from "railway/iac";

/** Set by you in Railway; the server refuses to start without them. */
export const REQUIRED_SECRETS = [
  "SESSION_SECRET",
  "TOKEN_ENCRYPTION_KEY",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_WEBHOOK_SECRET",
] as const;

/** Optional settings (docs/operations.md, "Environment variables"). Unset is fine; groups are all-or-none. */
export const OPTIONAL_SETTINGS = [
  "WEB_URL",
  "TOKEN_ENCRYPTION_KEY_PREVIOUS",
  "RECONCILE_INTERVAL_HOURS",
  "DELIVERY_RETENTION_DAYS",
  "OUTBOX_MAX_ATTEMPTS",
  "REPO_GATES",
  "DISCORD_TOKEN",
  "DISCORD_APPLICATION_ID",
  "SLACK_SIGNING_SECRET",
  "JIRA_BASE_URL",
  "JIRA_EMAIL",
  "JIRA_API_TOKEN",
  "JIRA_WEBHOOK_SECRET",
  "JIRA_ACCOUNT_ID",
  "LINEAR_API_KEY",
  "LINEAR_WEBHOOK_SECRET",
  "ATLASSIAN_CLIENT_ID",
  "ATLASSIAN_CLIENT_SECRET",
  "LINEAR_CLIENT_ID",
  "LINEAR_CLIENT_SECRET",
  "BRIDGE_SECRET",
  "BRIDGE_OUTBOUND_URL",
  "TRACKER_ROUTES",
] as const;

export default defineRailway((_ctx, project) => {
  const db = postgres("postgres");

  const web = service("web", {
    source: github("journey-to-code-org/open.project", { branch: "main" }),
    // The root Dockerfile builds the image. Migrations run before the new version starts; a failed migration stops the
    // deploy, so the old version keeps serving.
    preDeploy: "npm run db:migrate",
    healthcheck: "/healthz",
    healthcheckTimeout: 60,
    replicas: 1,
    env: {
      NODE_ENV: "production",
      DATABASE_URL: db.env.DATABASE_URL,
      // The address GitHub, Discord, Slack and Teams call back to. Railway fills in this service's domain; with a
      // custom domain, set PUBLIC_URL to it instead.
      PUBLIC_URL: "https://${{RAILWAY_PUBLIC_DOMAIN}}",
      ...Object.fromEntries([...REQUIRED_SECRETS, ...OPTIONAL_SETTINGS].map((name) => [name, preserve()])),
    },
  });

  return project("open.project", { resources: [db, web] });
});
