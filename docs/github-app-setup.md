# Creating the GitHub App

Settings → Developer settings → GitHub Apps → **New GitHub App** (under your org for a shared
deployment).

| Setting | Value |
| --- | --- |
| Homepage URL | your `PUBLIC_URL` |
| Callback URL | `${PUBLIC_URL}/auth/github/callback` |
| Expire user authorization tokens | ✅ on (keep it on; decision D41) |
| Request user authorization (OAuth) during installation | ✅ on |
| Webhook URL | `${PUBLIC_URL}/webhooks/github` (use a tunnel such as smee.io or `cloudflared` locally) |
| Webhook secret | `GITHUB_WEBHOOK_SECRET` |

Install the App on **selected repositories**, not all repositories (decision D49). Narrow any existing
all-repository installation to the repositories open.project should see.

## Permissions

Each permission below is the exact set the code requests. `KEEP` means it is already granted, `CHANGE`
means you edit it, and `NEW` means you add it. The "Why" column names the feature that needs it.

| Scope → Permission | Level | Mark | Why |
| --- | --- | --- | --- |
| Repository → Metadata | Read | KEEP | required; repository names and visibility |
| Repository → Contents | Read and write | CHANGE (from Read) | merge (GitHub requires Contents write to merge); changelog PRs (create a branch and commit); reading `CHANGELOG.md` and `package.json`; update-branch on the head repository (decisions D4, D3) |
| Repository → Issues | Read and write | KEEP | issues, labels, milestones, sub-issues, comments, promote, discussion conversion |
| Repository → Pull requests | Read and write | KEEP | PR queue and detail, reviews, review threads, review requests, draft toggle, update-branch |
| Repository → Discussions | Read and write | KEEP | discussions, comments, poll votes, answers, conversion (decision D23 keeps them off on potomac-hq) |
| Repository → Checks | Read | NEW | check runs and suites in the PR checks and release views |
| Repository → Commit statuses | Read | NEW | legacy statuses in the checks rollup and the `status` event |
| Repository → Deployments | Read | NEW, optional | deploy status per environment in the release view. Drop it with that panel (decision D5) |
| Organization → Projects | Read and write | KEEP | Projects V2 boards, items and fields. Organisation boards only (decision D42) |
| Organization → Members | Read | KEEP | assignee suggestions |

Not requested, on purpose: Administration (branch protection is read from `REPO_GATES`, not GitHub;
decision D2), Actions and Workflows (no run data, no writes under `.github/workflows`), organisation
issue fields (decision D21), and account permissions.

After you change permissions, GitHub asks the installation owner to accept the new permissions. Accept
them on the installation (LV1 in `docs/operations.md`).

## Subscribe to events

Subscribe the App to exactly the events in the list below. Each one is the name GitHub uses in
`X-GitHub-Event`. `doc-events.test.ts` compares this list with `HANDLED_EVENTS` in
`packages/sync/src/normalize.ts`, so the list changes only with the code.

<!-- events:start -->
- `projects_v2_item`
- `issues`
- `pull_request`
- `pull_request_review`
- `discussion`
- `discussion_comment`
- `issue_comment`
- `projects_v2`
- `label`
- `milestone`
- `sub_issues`
- `pull_request_review_comment`
- `pull_request_review_thread`
- `check_run`
- `check_suite`
- `status`
- `push`
- `release`
- `installation`
- `installation_repositories`
<!-- events:end -->

Not subscribed, on purpose: `deployment_status` (decision D39: deploy status is read on demand),
`workflow_run` and `deployment` (no feature needs them, and `workflow_run` needs Actions, which is not
requested). `issue_comment` was added for tracker comment sync and @mention notifications; an App created before
it needs the event ticked under **Subscribe to events** (no new permission: Issues covers it). GitHub has no webhook for poll votes (decision D14).

What each event is for:

| Event | Actions used | Feature | Permission needed |
| --- | --- | --- | --- |
| `projects_v2_item` | archived, converted, created, deleted, edited, reordered, restored | board and channel notices | Projects |
| `issues` | all actions | issue views, notices | Issues |
| `pull_request` | all actions | PR queue, notices | Pull requests |
| `pull_request_review` | all actions | review state | Pull requests |
| `discussion` | all actions | discussions | Discussions |
| `discussion_comment` | created, deleted, edited | discussions, tracker comment sync, @mention notifications | Discussions |
| `issue_comment` | created | tracker comment sync, @mention notifications | Issues |
| `projects_v2` | closed, created, deleted, edited, reopened | project settings refresh | Projects |
| `label` | archived, created, deleted, edited, unarchived | label lists | Metadata |
| `milestone` | closed, created, deleted, edited, opened | milestone lists | Issues or Pull requests read |
| `sub_issues` | sub_issue_added, sub_issue_removed, parent_issue_added, parent_issue_removed | epic progress | Issues read |
| `pull_request_review_comment` | created, deleted, edited | review workspace | Pull requests |
| `pull_request_review_thread` | resolved, unresolved | review workspace | Pull requests |
| `check_run` | created, completed | CI status | Checks read |
| `check_suite` | completed | CI status | Checks read |
| `status` | no action field | legacy statuses | Commit statuses read |
| `push` | no action field | release view refresh when staging or main moves | Contents |
| `release` | created, deleted, edited, prereleased, published, released, unpublished | release view | Contents |
| `installation` | created, deleted, new_permissions_accepted, suspend, unsuspend | installation lifecycle | none |
| `installation_repositories` | added, removed | installation lifecycle | none |

Public preview: GitHub documents `discussion`, `discussion_comment`, `projects_v2` and `projects_v2_item`
as public preview events, so their payloads may change. Check them against a real delivery before you
rely on them (LV3 in `docs/operations.md`).

Payload keys the code reads: `node_id`, `project_node_id`, `content_node_id`, `repository.node_id`,
`installation.id`, `head_sha` for check runs and suites, `sha` for `status`, and `after` for `push`.
Keys marked VERIFY in the code must be checked against a recorded delivery.

Then, after creating the App: generate a private key (`GITHUB_APP_PRIVATE_KEY_PATH`), copy the App ID,
the Client ID, and generate a client secret. Then **Install App** on your organisation.

## Trackers

Trackers need no new GitHub App permissions or events. Creation and status writes use the linked person's own token, which already needs the Issues, Pull requests, Discussions and Projects access the app has. Tracker credentials (Jira, Linear, their sign-in clients and the bridge) are set in `.env`; see `.env.example`.

# Creating the Discord application

1. <https://discord.com/developers/applications> → New Application. Copy the **Application ID**.
2. Bot → Reset Token → `DISCORD_TOKEN`. No privileged intents are expected (VERIFY in LV4).
3. OAuth2 → URL Generator: scopes `bot` and `applications.commands`. Bot permissions: *Send Messages*,
   *View Channels*, and *Embed Links*. Open the URL to add the bot to your server.
4. The person who runs `/project use`, `/standup` or `/report` needs the Discord **Manage Channels**
   permission in that channel. This is their permission, not the bot's. The command states it
   (`docs/privacy-and-visibility.md`, rule 8).
5. `npm run discord:register` (set `DISCORD_DEV_GUILD_ID` for instant updates while developing).

Channel output shows titles, counts and activity only for public repositories, read as the person who
linked the channel (decision D31; ADR 0007). Private repositories produce no output on a channel.
