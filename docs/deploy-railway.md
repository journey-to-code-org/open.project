# Deploying to Railway

open.project runs on Railway as one **web** service, built from the repository's `Dockerfile`, and one **Postgres**.
Both are declared in `.railway/railway.ts` (Railway Infrastructure as Code). The older `railway.json` format is
deprecated by Railway and is not used.

What the definition sets:

- The web service builds from `main` of `journey-to-code-org/open.project` with the root `Dockerfile`.
- Before each deploy, `npm run db:migrate` runs. Every migration is re-runnable, and a failing one stops the deploy, so
  the running version keeps serving.
- The health check is `/healthz`, with 60 seconds to pass.
- One replica. The live feed keeps its subscribers in memory, so more replicas would miss events (decision N5).
- `NODE_ENV=production`, `DATABASE_URL` from the Postgres service, and `PUBLIC_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}`.
- Every secret and optional setting is `preserve()`. The file never holds a value; Railway keeps the one you set.

`apps/server/src/deploy-config.test.ts` fails CI if the server reads a variable that `.railway/railway.ts` does not
declare, and the `image` job in CI builds the real image, migrates twice, boots it in production mode and checks
`/healthz`.

## Before you start

- A Railway account and the CLI (`npm i -g @railway/cli`, then `railway login`).
- The GitHub App, created as in `docs/github-app-setup.md`. You will change its URLs to the Railway address below.
- Railway's GitHub app with access to `journey-to-code-org/open.project`, so Railway can build from it.

## First deploy

1. **Create and link the project.** In the repository:

   ```sh
   railway init --name open.project   # or create it in the dashboard, then: railway link
   railway config plan                # read it: it should add "postgres" and "web" and remove nothing
   railway config apply
   ```

2. **Give the web service an address.**

   ```sh
   railway domain --service web
   ```

   This makes a `*.up.railway.app` address, which `PUBLIC_URL` picks up. For your own domain, run
   `railway domain open.example.com --service web`, add the DNS records it prints, and set `PUBLIC_URL` to
   `https://open.example.com` (and `WEB_URL` too if the web app is served elsewhere).

3. **Set the required secrets** without deploying after each one:

   ```sh
   S="--service web --skip-deploys"
   railway variable set SESSION_SECRET="$(openssl rand -hex 32)" $S
   railway variable set TOKEN_ENCRYPTION_KEY="$(openssl rand -hex 32)" $S
   railway variable set GITHUB_APP_ID=123456 GITHUB_APP_CLIENT_ID=Iv1.xxxx $S
   railway variable set GITHUB_APP_CLIENT_SECRET=xxxx GITHUB_WEBHOOK_SECRET=xxxx $S
   railway variable set GITHUB_APP_PRIVATE_KEY --stdin $S < your-app.private-key.pem
   ```

   Keep a copy of `TOKEN_ENCRYPTION_KEY` somewhere safe. Without it, stored GitHub tokens and chat webhook URLs cannot
   be opened, and everyone has to sign in and link again. Rotation is in `docs/operations.md`, "Secret rotation".

4. **Point the GitHub App at Railway.** In the App's settings, with your address in place of `ADDRESS`:

   | Setting | Value |
   | --- | --- |
   | Homepage URL | `https://ADDRESS` |
   | Callback URL | `https://ADDRESS/auth/github/callback` |
   | Webhook URL | `https://ADDRESS/webhooks/github` |

5. **Deploy.** `railway redeploy --service web`, or push to `main`. Watch it with `railway logs --service web`. If a
   required variable is missing, the server stops at boot and the log names it.

6. **Check it.** `https://ADDRESS/healthz` answers `{"ok":true}`, and the web app's "Sign in with GitHub" brings you
   back signed in.

## Optional features

Set these the same way (`railway variable set NAME=value --service web`). Each group is all-or-none, as listed in
`docs/operations.md`, "Environment variables".

| Feature | Variables | Also |
| --- | --- | --- |
| Discord bot | `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID` | Register the commands once, from your machine: `npm run discord:register` with the same two values in `.env`. |
| Slack commands | `SLACK_SIGNING_SECRET` | The Slack app's request URL is `https://ADDRESS/chat/slack/commands` (`docs/chat-commands.md`). |
| Teams commands | none | Endpoints are made in the web app; their URLs start with `https://ADDRESS/chat/teams/`. |
| Release gates | `REPO_GATES` | `docs/operations.md`, "Release gate configuration". |
| Jira, Linear, bridge | see `docs/tracker-setup.md` | Their webhook URLs are `https://ADDRESS/webhooks/jira`, `/webhooks/linear` and `/webhooks/bridge`. |

A variable that is not in `.railway/railway.ts` still works if you set it in Railway, but `railway config plan` may
offer to remove it. Add new variables to the file instead.

## Updating

Push to `main`. Railway builds the image, runs the migrations, waits for `/healthz`, then switches traffic. Migrations
only add tables, columns and indexes, so the previous version keeps working against the new schema, and a rollback in
the Railway dashboard is safe. A migration that removes or renames something would break that; none does today, and
any future one needs its own two-step plan.

After changing `.railway/railway.ts`, run `railway config plan` and read it before `railway config apply`.

## Backups

Turn on backups for the Postgres service in the Railway dashboard. The database holds identities, sealed tokens,
mappings and the outbox, not project data (ADR 0001), so losing it means people sign in and link again; GitHub keeps
the projects.

## Live checks after the first deploy

The go-live checklist is in `docs/operations.md`. Railway covers LV6 (migrations on production Postgres) once the first
deploy passes. `npm run live-check` runs the GitHub GraphQL checks against a sandbox organisation
(`docs/live-checks.md`).
