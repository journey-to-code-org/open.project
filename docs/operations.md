# Operations

This page is for whoever runs open.project. It says what runs, what is kept, what can be lost, and
which GitHub settings you change by hand.

Decision numbers (D1 to D49) refer to the owner's decision list for this build. Each one is named where
it applies, so you can see why a setting is the way it is.

Status of this page: a draft written before the code was finished. Items marked **VERIFY** have not been
checked against a live GitHub or Discord response. Nothing in this page is claimed as tested in
production.

## Deployment shape

- **One replica.** The live feed, the draft store (10-minute TTL), and the rate budgets live in
  process memory (decision D11). Do not run two server instances. Two replicas would split live
  invalidations and double the rate budget.
- **Postgres in production.** Set `DATABASE_URL`. `NODE_ENV=production` refuses to start without it.
  The in-memory store is for development only and forgets everything on restart.
- **Migrations.** Run `npm run db:migrate` before the first start and after each upgrade. The runner
  records each file in `schema_migrations` and runs it in a transaction. Files `002` to `015` are in use;
  `016` to `019` are reserved.

| File | What it adds |
| --- | --- |
| `002_outbox.sql` | `outbox_jobs`, `sync_watermarks`, and `event_name` on deliveries |
| `003_secrets_hashed.sql` | Deletes existing sessions and Discord link codes. **Users sign in again once.** |
| `004_discord_repos_schedules.sql` | Discord channel repositories and schedules; `titles_disabled`, `failure_count`, `owner_notice_pending` on channel projects |
| `005_discussion_issue_links.sql` | Discussion-to-issue links |
| `006_automation.sql` | Automation rules and run log |
| `007_chat_channels.sql` | Slack and Teams channel mappings |
| `008_installations.sql` | Installation lifecycle status |
| `009_trackers.sql` | Tracker links (`tracker_links`), tickets waiting for a creator to link (`tracker_pending`), tracker accounts (`tracker_accounts`) and one-time link codes (`tracker_link_codes`). See `docs/tracker-setup.md` and ADR 0012. |
| `010_owner_notices.sql` | Owner notices (`owner_notices`) for the people who linked a Discord or chat channel (ADR 0012, D62). |
| `013_column_limits.sql` | Work-in-progress limits on board columns (`project_column_limits`), ids only. Set in a project's Settings by anyone GitHub says can edit the project. |
| `015_tracker_comment_syncs.sql` | One row per comment copied between a ticket and GitHub, per direction, so each copies once (`tracker_comment_syncs`), ADR 0012 D68. |
| `014_push_devices.sql` | Push notification devices (`push_devices`, endpoint and keys sealed) and each person's switches (`push_preferences`), ADR 0015. |

- The web build must exist for the server to serve the UI. A missing `apps/web/dist` logs a warning at
  boot. Run `npm run build` first.
- The server shuts down on `SIGTERM` in this order: it stops claiming jobs, waits up to 10 seconds for
  running jobs, closes live streams, then closes the server.

## Environment variables

Set these in `.env`. The groups follow `apps/server/src/config.ts`. A group marked "all, or none" must be set in full or
not at all. Setting one variable of it without the rest stops the server at boot, and the error names the missing one.

| Group | Variable | Required | What it controls |
| --- | --- | --- | --- |
| Server | `PORT` | optional, default `3000` | The port the server listens on. |
| | `PUBLIC_URL` | optional, default `http://localhost:3000` | The address GitHub and the sign-ins return to. It must not be localhost when `NODE_ENV=production`, and it must be https when a tracker sign-in is set up. |
| | `WEB_URL` | optional, default `PUBLIC_URL` | Where the web app is reached. The sign-ins redirect there. |
| | `NODE_ENV` | optional | `production` requires `DATABASE_URL` and a public `PUBLIC_URL`. |
| | `SESSION_SECRET` | required, at least 32 characters | Signs the session and sign-in cookies. |
| | `TOKEN_ENCRYPTION_KEY` | required | Seals GitHub user tokens and chat webhook URLs (ADR 0010). |
| | `TOKEN_ENCRYPTION_KEY_PREVIOUS` | optional | The previous key, during rotation (see "Secret rotation"). |
| GitHub App | `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET` | required | The App's identity, its sign-in client and its webhook secret. |
| | `GITHUB_APP_PRIVATE_KEY_PATH` or `GITHUB_APP_PRIVATE_KEY` | one is required | The App's private key. The path wins when both are set. |
| | `GITHUB_APP_SLUG` | optional | The App's name as in `https://github.com/apps/<slug>`. The setup checklist (Your settings) links to its install page with it; without it, the step explains but has no link. |
| Store | `DATABASE_URL` | required in production | Postgres for sessions, the outbox, tracker links and link codes. Without it the in-memory store is used, which forgets everything on restart. |
| Workers | `RECONCILE_INTERVAL_HOURS` | optional, default `6` | How often the reconcile task runs (see "Reconciliation"). |
| | `DELIVERY_RETENTION_DAYS` | optional, default `14` | How long webhook deliveries are kept (see "Retention"). |
| | `OUTBOX_MAX_ATTEMPTS` | optional, default `8` | Failures before an outbox job is dead. |
| Release gates | `REPO_GATES` | optional | One JSON entry for each repository that uses release features (ADR 0008). A malformed value stops the server at boot. |
| Discord | `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID` | optional. The application id is required when the token is set. | Starts the Discord bot. |
| Slack commands | `SLACK_SIGNING_SECRET` | optional | Turns on the `/openproject` slash command and its board buttons (ADR 0013). Without it `/chat/slack/commands` and `/chat/slack/interactions` answer 404. See `docs/chat-commands.md`. |
| Push notifications | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | all three, or none | Personal push notifications (ADR 0015). See `docs/push-notifications.md`. |
| Jira | `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_WEBHOOK_SECRET` | all four, or none | The Jira adapter. `JIRA_ACCOUNT_ID` is optional. See `docs/tracker-setup.md`. |
| Linear | `LINEAR_API_KEY`, `LINEAR_WEBHOOK_SECRET` | both, or none | The Linear adapter. See `docs/tracker-setup.md`. |
| Jira sign-in | `ATLASSIAN_CLIENT_ID`, `ATLASSIAN_CLIENT_SECRET` | both, or none | Linking Jira accounts. See `docs/tracker-setup.md`. |
| Linear sign-in | `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` | both, or none | Linking Linear accounts. See `docs/tracker-setup.md`. |
| Bridge | `BRIDGE_SECRET`, `BRIDGE_OUTBOUND_URL` | both, or neither | The generic bridge for other tools. See `docs/tracker-setup.md`. |
| Routes | `TRACKER_ROUTES` | optional JSON array | Which tickets become GitHub items. No route means no write. See `docs/tracker-setup.md`. |

The tracker variables are not yet in `.env.example`. The names above are the ones the code reads.

## Worker tasks

All tasks run in one scheduler inside the server process.

| Task | When | What it does |
| --- | --- | --- |
| `outbox` | continuous | Claims due outbox jobs under a lease and runs their sink |
| `workflow` | continuous | Runs automation rules as their creators (ADR 0011) |
| `discord-schedules` | every 30 s | Sends standups and reports that are due (decision D22) |
| `reconcile` | every `RECONCILE_INTERVAL_HOURS` (default 6) | See "Reconciliation" |
| `prune` | every hour | See "Retention". Logs the counts it deleted |

## Outbox and retries

Each webhook is written as a delivery row and one job per sink. A failed job is retried with this
backoff. The delay is `min(3600 s, 5 s × 2^(attempt−1))`, plus 0 to 1 second of jitter.

| After failure number | Next attempt after |
| --- | --- |
| 1 | 5 s |
| 2 | 10 s |
| 3 | 20 s |
| 4 | 40 s |
| 5 | 80 s |
| 6 | 160 s |
| 7 | 320 s |
| 8 | the job is marked `dead` (`OUTBOX_MAX_ATTEMPTS`, default 8) |

Delivery is at least once. A crash between a successful send and the completion write sends again.
Discord may then show a duplicate message (ADR 0005). Dead jobs stay in `outbox_jobs` with
`status = 'dead'` and their `last_error`. They are pruned after 30 days. Error text is fixed and holds no
secret.

## Tracker jobs

Tracker work uses two outbox sinks (ADR 0012):

- `tracker-inbound` holds one job for each accepted Jira or Linear webhook (a created ticket or a status change), and one
  for each pending ticket that a creator's link releases. A job holds the tracker's ticket id, the actor's account id and
  an event key, and no content. The job reads the ticket and GitHub when it runs.
- `tracker:<linkId>` holds one job for each GitHub event that touches a tracker link. It reads GitHub as the link's
  creator, and it writes only to the tracker.

The bridge does not queue. Its webhook is handled in the request, and it answers `503` when handling fails. The sender
should then send the same message again (`docs/tracker-setup.md`, section 5).

A job that fails `OUTBOX_MAX_ATTEMPTS` times (default 8) is `dead`, and stays in `outbox_jobs` for 30 days. Its
`last_error` is `HTTP <status>` when the failure carried a status, and otherwise the error's class name, such as
`TrackerError`. To find dead tracker jobs, select rows with `status = 'dead'` and a `sink` that starts with `tracker`. A
job that skips its write, for example because a route was removed, is not dead. It succeeds, and the reason is in the log
(`tracker create skipped`, `tracker status skipped` or `tracker link skipped`, each with a `reason`). A job whose
provider's variables were removed fails with `TrackerError` until they are set again, and dies when its attempts run out.

Creation can leave a second GitHub item after a crash, in a narrow window (D61, ADR 0012).

## Reconciliation

Every `RECONCILE_INTERVAL_HOURS` (default 6, decision D29) the reconcile task does three things.

1. **Boards.** It sends a reconcile invalidation to each open project subscription. The open board
   re-reads from GitHub, which corrects missed changes and deletions (decision D7, D33).
2. **Failed deliveries.** It asks GitHub's App delivery API for deliveries GitHub recorded as failed. Any
   whose delivery id is not in the ledger is redelivered (decision D33). **VERIFY** the delivery API
   endpoints and the payload shape.
3. **Mappings.** It re-checks each Discord and chat channel mapping. If the person who linked a
   mapping can no longer read its project, the mapping stops sending titles (`titles_disabled`), and the
   owner is told in the next message (ADR 0007).

Watermarks in `sync_watermarks` record the last reconcile time. Installation status is refreshed from the
`installations` table.

**What reconciliation cannot recover.** Deliveries that GitHub never recorded as failed, and deliveries
whose record GitHub no longer keeps (**VERIFY** GitHub's retention of delivery records). Reconciliation
cannot list them, so it cannot redeliver them. Boards fix themselves on the next re-read, but a channel
misses that event (decision D33).

Manual recovery: in the GitHub App settings, open **Advanced**, then **Recent deliveries**, find the
delivery, and select **Redeliver** (**VERIFY** the menu labels). A redelivery reuses the same
`X-GitHub-Delivery` id, so a delivery that is already in the ledger is not processed twice.

## Retention

The `prune` task runs hourly and deletes, in this order:

| Data | Kept for | Notes |
| --- | --- | --- |
| Done outbox jobs | 7 days | Fixed |
| Dead outbox jobs | 30 days | Fixed |
| Webhook deliveries | 14 days, set by `DELIVERY_RETENTION_DAYS` | Only when no pending or running job still refers to the delivery |
| Expired sessions and Discord link codes | until expiry | Fixed |
| Automation run log | 30 days | Fixed |
| Pending tracker tickets | 7 days | Fixed. A ticket whose creator has not linked is dropped after seven days. |
| Tracker link codes | 15 minutes, until expiry | Also removed when used. |
| Owner notices | until dismissed | Not pruned. |
| Tracker links and accounts | until removed | Not pruned. A creator removes a link with `DELETE /api/tracker-links/:id`. A person removes an account with `DELETE /api/tracker/accounts/:provider`. |

**Effect on redelivery.** Pruning removes the delivery id, which is the dedupe key. A redelivery of a
pruned delivery is processed again. GitHub documents no redelivery window (**VERIFY**), so 14 days is a
guess. Raise `DELIVERY_RETENTION_DAYS` if you redeliver old events (decision D7).

Data that is not kept: titles, bodies and actor logins are never stored in job rows (ADR 0005), and
open.project stores no copy of GitHub content (ADR 0009).

## Rate budgets

Budgets are in process and are read from GitHub's `x-ratelimit-*` headers, not from constants.

- **REST and GraphQL are budgeted separately.** GraphQL points are real costs from `rateLimit { cost }`.
- **Installation GraphQL** starts at 5,000 points an hour and rises with repository count (capped at
  12,500, or 10,000 on GitHub Enterprise Cloud). A user token has 5,000 points an hour.
- **Reserve.** The budget keeps 20 percent in reserve. The 80 percent ceiling of the 5,000-point hourly
  limit is rule 15 in `docs/privacy-and-visibility.md`.
- **GitHub's secondary limits.** GraphQL is capped at 2,000 points a minute per endpoint. Content-creating
  requests, mutations included, are capped at 80 a minute and 500 an hour. A secondary-limit response
  pauses the principal that caused it.
- **Per-user limits.** Mutations at 60 a minute. Reads at 120 a minute.
- **When a budget runs out** the route answers `429` with `Retry-After`.

Verify the budget against real headers before you rely on it (LV10).

## Live feed and boards

- Boards poll every 120 seconds while visible, and invalidations coalesce with the poll (decision D32).
  Issue and pull request events do not reach project subscribers, so private activity does not leak
  through timing (ADR 0006).
- Streams close on logout, when a permission re-check fails, and when the project owner check fails.
- After a reconnect, the open board refetches (`kind: "reconnect"`).
- Viewer checks are cached for 5 minutes. A person who loses access loses the stream within 5 minutes.
- Behind a proxy, the stream needs its timeouts checked (LV9).

## Discord and chat

- **Discord.** Slash commands are registered with `npm run discord:register`. `/project use`, `/standup`
  and `/report` need the invoker's Manage Channels permission (`docs/privacy-and-visibility.md`, rule 8).
- **Channel output** shows titles, counts and activity only for public repositories, read as the linking
  person (decision D31, ADR 0007). Private repositories produce nothing on any channel.
- **Failing channels.** A send that gets 403 or 404 is counted. The third in a row unmaps the channel,
  and the owner is told in the next message.
- **Chat (Slack and Teams), outbound.** Webhook URLs are added per project in the web app, checked against a host and
  path allowlist, and stored sealed (ADR 0010). **VERIFY** the Teams host list (LV5).
- **Chat (Slack and Teams), inbound commands** (ADR 0013, `docs/chat-commands.md`). `/chat/slack/commands` checks
  Slack's signature under `SLACK_SIGNING_SECRET`; `/chat/teams/:endpointId` checks the HMAC under that endpoint's sealed
  token. Commands act as the GitHub person linked by a one-time code made in the web app. **VERIFY** the Teams activity
  fields and HMAC against a live request (LV21).
- **Discord merges into `main`** are refused (decision D38).
- **Owner notices.** The person who linked a Discord or chat channel is told when the channel is unmapped, or when its
  titles go off because they can no longer read the project. A notice is kept until it is dismissed
  (`POST /api/me/notices/dismiss`), is shown only to that person, and is never pruned (ADR 0012, D62).

## Release gate configuration

Set `REPO_GATES` to a JSON array with one entry per repository that uses release features (ADR 0008,
decision D2). Without an entry, the repository has no release tab, and merges and PR creation into its
default branch are refused (default-deny). A malformed value stops boot.

The entry for potomac-hq looks like this. Replace the `mainMergers` login with the person who merges
`staging` into `main`:

```json
[{"repository":"Potomac-Solutions/potomac-hq","stagingBranch":"staging","mainBranch":"main",
  "requiredChecks":["Domain tests, nothing installed","Types, boundaries, unit and integration tests",
    "End-to-end tests","Changelog gate","Container builds and starts"],
  "changelogFile":"CHANGELOG.md","versionFile":"package.json","dependabotExempt":true,
  "checkAppId":15368,"mainMergers":["<the login that merges staging into main>"],
  "denyWrites":["labels","milestones","branches","settings"],"denyAutomation":true}]
```

- The five required check names are the job names in potomac-hq's `ci.yml` (decision D40 denies
  label, milestone, branch and settings writes on potomac-hq; decision D24 explains why).
- The Deploy job is not a gate. It shows as deploy status (decision D3 and ADR 0008).
- `checkAppId` 15368 is the GitHub Actions app. **VERIFY** it against a live check run (LV14).
- **Owner fix in potomac-hq (not in this app).** The `ci.yml` check for a release PR compares `head_ref`
  only, so a fork branch named `staging` passes CI. The app blocks it (cross-repository PRs fail
  `release-head`), but CI should check `head.repo` too. Change that in potomac-hq's `ci.yml`.

## Branch protection (owner steps on potomac-hq)

GitHub's own merge button bypasses the app's gates. Protection on GitHub is the real enforcement
point, so turn it on before any merge feature is used (decision D3). As of 2026-11-29, `main` and
`staging` had no required checks, no required approvals, and admin bypass allowed.

For **each** of `main` and `staging` in `Potomac-Solutions/potomac-hq`:

1. Repository **Settings → Branches** (or **Rules → Rulesets** if the repository uses rulesets). Choose
   **Add rule** and enter the branch name. **VERIFY** the current menu labels.
2. Turn on **Require a pull request before merging**, and set **Required approvals** to **1**.
3. Turn on **Require status checks to pass before merging**. Add the five check names above, exactly as
   they appear in the list.
4. Turn on **Do not allow bypassing the above settings** (this is the "enforce admins" setting).
5. Turn on **Restrict who can push to matching branches**, and leave the list empty, so no one pushes
   directly.
6. Save.

The approval model is an owner choice. The app acts as the signed-in person, so that person cannot
approve their own pull request. Choose a second approving login, or rely on the typed version with
`mainMergers` (decision D38 keeps Discord out of merges into `main`). This is an open owner choice.

## GitHub App settings (owner steps)

Do these in the organisation's GitHub App settings. Each step names the decision that justifies it.

1. **Narrow repository access (decision D49).** Organisation **Settings → GitHub Apps**, open the App,
   choose **Configure**, and set **Repository access** to **Only select repositories**. Review any other
   App with all-repository access (**VERIFY** the labels).
2. **Change Contents to Read and write (decisions D4 and D3).** App **Settings → Permissions & events**,
   Repository permissions, **Contents**: change from Read to **Read and write**.
3. **Add Checks, Commit statuses (decisions D4 and D5).** Same page. Set **Checks** to Read, and
   **Commit statuses** to Read.
4. **Add Deployments, if you want deploy status (decision D5).** Set **Deployments** to Read. Skip it to
   drop the deploy panel.
5. **Subscribe to the events in `docs/github-app-setup.md`** (decision D39 explains why
   `deployment_status` is not among them). Save.
6. **Accept the new permissions on the installation.** GitHub asks the installation owner to accept a
   permission change. Accept it on the installation (**VERIFY** where GitHub shows the request).
7. Keep **Expire user authorization tokens** on (decision D41).

## Secret rotation

- **`TOKEN_ENCRYPTION_KEY`.** Generate a new key with `openssl rand -hex 32`. Copy the current key into
  `TOKEN_ENCRYPTION_KEY_PREVIOUS`, put the new key in `TOKEN_ENCRYPTION_KEY`, and restart. New seals use
  the new key, and opening tries both (ADR 0010). Keep the previous key set until you confirm that no
  sealed value needs it. No batch re-seal job is planned, so **VERIFY** whether values are re-sealed
  on read before you remove it. Removing the key early makes some stored tokens unreadable, and those
  people must sign in again.
- **`GITHUB_WEBHOOK_SECRET`.** Change it in the App settings and in `.env` together. Deliveries signed
  with the old secret are rejected until both match.

## Logs

- The OAuth callback and login routes are logged without their query strings, so no OAuth code appears.
- Cookie and authorization headers are never logged. Link codes and OAuth codes are never logged.
- Errors that are stored or logged carry fixed text and the status code only. A sealed webhook URL never
  appears in a log or in `last_error` (ADR 0010).

## Checks before go-live

Each item is a live check. None of them is claimed as done.

- [ ] **LV1.** The App permission and event changes above are made, and the installation accepts them.
- [ ] **LV2.** Each new GraphQL mutation runs against a sandbox organisation's repository and board, not
      against potomac-hq or a board that matters.
- [ ] **LV3.** Recorded deliveries for `sub_issues`, `status`, `push`, `installation` and
      `installation_repositories` are captured from a sandbox. Their payload keys are checked against the
      normalizer. Confirm the public-preview events too (`discussion`, `discussion_comment`, `projects_v2`,
      `projects_v2_item`).
- [ ] **LV4.** Discord context menus, the modal, the 3-second reply deadline with real GitHub latency,
      buttons, polls, Manage Channels enforcement, and bot permissions, in a test guild.
- [ ] **LV5.** Slack and Teams posts to a workspace and a Teams channel the owner controls. Check the Teams
      host allowlist.
- [ ] **LV6.** Migrations `002` to `014` on the production Postgres, and the Postgres contract suite in CI. `009`
      (trackers), `010` (owner notices), `011` (calendar feeds) and `012` (chat commands) are new since the last deploy.
- [ ] **LV7.** potomac-hq, read only: PR list, checks, release status and deploy status, with the owner's
      session. Changelog and release PRs only after owner approval, on a sandbox branch. **Merges are never
      tested against potomac-hq.**
- [ ] **LV8.** Organisation Projects V2 boards are checked with the owner's app session, because the
      `gh` token lacks `read:project`.
- [ ] **LV9.** The live feed through the production proxy: timeouts, reconnect, and the refetch after
      reconnect.
- [ ] **LV10.** The rate budget against real `x-ratelimit` headers, and the secondary-limit behaviour.
- [ ] **LV11.** A manual browser pass: keyboard use, a screen-reader spot check, 360 px width, and dark-mode
      contrast.
- [ ] **LV12.** One automation rule on a sandbox project with a sandbox pull request. Never on potomac-hq.
- [ ] **LV13.** Discussions on a test repository with Discussions enabled: votes, answers and conversion.
      potomac-hq keeps Discussions disabled (decision D23).
- [ ] **LV14.** Every VERIFY item in this page and in the code is checked against a recorded delivery or a
      live response before the matching feature is called built. Named items: the merge head-mismatch
      message; the `NEUTRAL` check conclusion for required checks; pending review rules; inline comment
      placement; the PR file patch omission; milestone due dates; the webhook redelivery window; the App
      delivery endpoints (D33); the `ProjectV2` public field (D48); and the Actions app id 15368.

- [ ] **LV21.** Slack and Teams inbound commands, as listed in ADR 0013.
- [ ] **LV22.** The new GraphQL writes on a sandbox: `updatePullRequest` with labels and a milestone (D46), and
      `updateProjectV2Field` with options and with an iteration configuration (D21, D47), including that options and
      iterations sent with their ids keep item values. Check whether GitHub accepts overlapping iterations, which the
      server refuses.
- [ ] **LV23.** A published release reaches a sandbox Discord channel once (D45). Check that GitHub sends `published`
      for both releases and pre-releases.
- [ ] **LV24.** The installable app on the deployed site (docs/install-the-app.md): install it from Chrome on a desktop
      and from Safari on an iPhone, sign in with GitHub from the installed app, and check that the sign-in comes back
      into the app window. Deploy a change and check the installed app shows it on the next load. Checked so far only
      against `vite preview` in headless Chrome (installable, offline page, nothing from `/api` cached).
- [ ] **LV27.** The setup checklist (Your settings) on the deployed site, as someone new: it lists your account and
      organizations with the App installed or not, the install link opens the App's install page (`GITHUB_APP_SLUG`),
      and each step turns done after linking Discord (`/link`), a chat account, a tracker and notifications. Check
      `viewer.organizations` lists organizations that restrict third-party access too, or say which it leaves out.
- [ ] **LV28.** Comment sync on a route with `syncComments: true`, against real Jira and Linear: a GitHub comment
      appears on the ticket once, a ticket comment by a linked person appears on GitHub as them once, neither
      copy bounces back, and an unlinked author's comment is skipped. Confirm the Jira `comment_created` payload
      and Linear's `Comment` payload carry the ids the parsers read.
- [ ] **LV26.** Slack buttons in a sandbox workspace (docs/chat-commands.md): with Interactivity pointed at
      `/chat/slack/interactions`, send `/openproject board`, move a card with **Move to…** and check the Status changes on
      GitHub as the clicking person and the board is replaced; press **Refresh**; click as an unlinked Slack user and
      check the private "link first" message. Check `channel.id` and `team.id` in a real block_actions payload (VERIFY).
- [ ] **LV25.** Push notifications on the deployed site with VAPID keys set (docs/push-notifications.md): turn them on in
      Chrome on a desktop and in the installed app on an iPhone, send a test, then request a review, assign an issue
      and @mention the person in a discussion comment on a sandbox repository. Check each arrives once, a private
      repository's notification has no title, a click opens the item, and removing a device stops them. Check the
      `pull_request_review_comment` payload shape (`comment.body`) on a real delivery (VERIFY in normalize.ts).

Tracker and owner-notice checks are listed in ADR 0012, under "Live verification", and in
`docs/design/roadmap-completion.md`, section 11.2 (LV15 to LV20). None of them is claimed as passed.
