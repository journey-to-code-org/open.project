# open.project

**GitHub-first project management.** GitHub is the single source of truth. open.project gives
you a project-management UI over it, plus a Discord bot that works with the same data. Act from
whichever one makes sense: everything lands in GitHub, and every interface stays in sync.

- Plan in **GitHub Projects V2**: drafts, status, boards. Manage them here or in Discord.
- Discuss and decide in **GitHub Discussions** and polls *(phase 2)*.
- Track **issues** and review **pull requests** from the app or Discord *(phase 3)*.
- Leave any time. Your project is still just GitHub.

## What works today (tracer bullet)

| | Web | Discord | GitHub |
| --- | --- | --- | --- |
| Sign in / link account | GitHub OAuth | `/link` | — |
| Pick a project | owner → project list | `/project use owner number` | Projects V2 |
| View board by Status | ✅ | `/board` | ✅ |
| Add a draft issue | ✅ | `/draft title body` | ✅ |
| Change status | ✅ | — | ✅ |
| Promote draft → issue | ✅ | `/promote` (autocomplete) | ✅ |
| Live updates | SSE, board refreshes | channel notifications | webhooks |
| Trackers (Jira, Linear, bridge) | Linked-tickets panel, tracker accounts list | — | Created items (drafts, issues, discussions) |
| Request forms (GitHub issue forms) | Requests tab: fill in a form | — | Issue created as the client |

Change a card on github.com and the web board refreshes and the Discord channel is notified.
Add a draft in Discord and it appears on github.com and on the web board.

## How it works

```
 web app ─┐                         ┌─▶ live feed (SSE invalidations) ─▶ web app
 Discord ─┼─▶ act as the user ─▶ GitHub ─▶ webhooks ─▶ EventProcessor ─┤
 github.com ─────────────────────────┘                          └─▶ Discord notifier ─▶ channels
 Jira, Linear, bridge ─▶ tracker intake ─▶ act as the ticket's creator ─▶ GitHub item
 GitHub changes ─▶ tracker sink ─▶ the linked ticket's status
```

- **GitHub owns the data** ([ADR 0001](docs/adr/0001-github-is-the-source-of-truth.md)). Our Postgres holds only identities and mappings.
- **Multi-tenant GitHub App** ([ADR 0002](docs/adr/0002-multi-tenant-github-app.md)).
- **Interfaces act as the user** ([ADR 0003](docs/adr/0003-interfaces-act-as-the-user.md)), so GitHub enforces permissions and attribution.
- **Events are invalidations; sinks never write back** ([ADR 0004](docs/adr/0004-events-are-invalidations.md)). No sync loops, no leaks.

Vocabulary and layout: [CONTEXT.md](CONTEXT.md).

## Running locally

Requires Node 22+.

```sh
npm install
cp .env.example .env        # fill in, see docs/github-app-setup.md
npm run dev:server          # http://localhost:3000 (API, OAuth, webhooks, Discord bot)
npm run dev:web             # http://localhost:5173 (proxies /api and /auth to the server)
```

- Create the GitHub App and Discord app per [docs/github-app-setup.md](docs/github-app-setup.md).
- Without `DATABASE_URL` the server uses an in-memory store. For Postgres: set it, then `npm run db:migrate`.
- Forward webhooks locally with a tunnel, e.g. `npx smee-client -u https://smee.io/<id> -t http://localhost:3000/webhooks/github`.
- `npm run discord:register` installs the slash commands.

Production: `npm run build && npm start`. The server serves the built web app itself.

## Checks

```sh
npm run typecheck
npm test
```

## Roadmap

Status labels: **built** (in the code, with tests), **built, live-verify later** (in the code, but the
GitHub or Discord side is not yet checked on a real project; see [docs/operations.md](docs/operations.md)),
and **not built**. Decision numbers (D1, D23, ...) refer to section 9 of [docs/design/roadmap-completion.md](docs/design/roadmap-completion.md).

1. **Projects**: built, live-verify later. Drafts, status, promote, custom fields, clearing values, assignees for any org member, labels, milestones, iterations, sub-issues, sprint planning and analytics, reordering, adding an existing issue or PR, grouping and filtering, archive and delete, rename and close. Editing a select field's options (Status included) and an iteration field's iterations after creation (D21, D47): removals are named and confirmed, and a field changed on GitHub meanwhile is refused. Organisation issue fields stay out (D21).
2. **Discussions**: built, live-verify later, on a test repository only (potomac-hq keeps Discussions off, D23). Browse, participate, polls, convert discussion → issue with linked history.
3. **Pull requests**: built, live-verify later. PR queue, review workspace, inline comments, approve or request changes, checks, merge, labels and milestone (D46). Merges are tested only on a throwaway repository.
4. **Discord, fully**: built, live-verify later, in a test guild. Message context menus, poll buttons, PR quick actions, standups and reports, and release notices for public repositories (D45).
5. **More**: built, live-verify later. Epics via sub-issues, sprint planning, analytics, Slack and Teams outbound notifications, Slack and Teams commands (`link`, `use`, `board`, `draft`; in Slack the board has Move to… menus and Refresh; [ADR 0013](docs/adr/0013-inbound-chat-commands.md), [docs/chat-commands.md](docs/chat-commands.md)), explicit automation workflows ([ADR 0011](docs/adr/0011-workflows.md)).
6. **Trackers: Jira, Linear and any tool through a webhook bridge**: built, live-verify later. A ticket that matches a route becomes a GitHub draft, issue or discussion, created as the GitHub person linked to the ticket's creator, and the ticket stays linked to that item. GitHub changes move the linked ticket's status on every route. A status change in the ticket reaches the board's Status field only on a route with `syncStatus`. When a linked issue or discussion is closed, answered or reopened, the ticket gets one short comment with the item's kind, number and link only; drafts get none. On a route with `syncComments`, new comments copy both ways, each posted as its linked author. Not synced: comment edits, labels, assignees, priorities, due dates, title edits after creation, and deletions. See [docs/tracker-setup.md](docs/tracker-setup.md) and [ADR 0012](docs/adr/0012-trackers-are-adapters.md).
7. **Request forms**: built, live-verify later. Clients fill in a repository's GitHub issue forms from the Requests tab, and each submission becomes a GitHub issue created as the client. See [docs/intake-forms.md](docs/intake-forms.md).
8. **Calendar feed**: built, live-verify later. A personal ICS link shows milestone due dates (up to 500 open milestones per repository) and iteration dates for the repositories and boards you name, and nothing else. See [docs/calendar-feed.md](docs/calendar-feed.md).

potomac-hq release flow: built, live-verify later. The PR queue for `staging`, CI status, merge gates, release view, changelog PRs, release PRs and deploy status are built. Nothing has been run against potomac-hq yet: reads are checked first, after the App is installed there. Changelog and release PRs run only after owner approval. Merges are never tested on potomac-hq.

Engineering:

- Background job queue for sinks (transactional outbox): built ([ADR 0005](docs/adr/0005-outbox-at-least-once.md)).
- Reconciliation for missed webhooks: built, live-verify later. Deliveries GitHub never recorded as failed are not recovered (D33).
- Delivery-ledger pruning: built.
- Rate-limit budgeting per installation: built, live-verify later. Single replica only (D11).
- Web UI components from [Zubra](https://github.com/journey-to-code-org/zubra)'s registry: built for the board (columns with drag and drop, card actions menu), with more to follow ([ADR 0014](docs/adr/0014-ui-components-from-zubra.md)).
- Installable app (PWA): built. Install it from Chrome, Edge or Safari for its own window and icon; only the app's own files are kept on the device, never GitHub data ([docs/install-the-app.md](docs/install-the-app.md)).
- Push notifications: built, live-verify later. Review requests, assignments and @mentions, per person and per device, with private titles left out ([ADR 0015](docs/adr/0015-personal-push-notifications.md), [docs/push-notifications.md](docs/push-notifications.md)).
- Setup checklist: built, live-verify later. Your settings shows what is left to do (the GitHub App on your accounts, the installed app, notifications, Discord, Slack or Teams, trackers), and Home nudges until it is done.

Not built:

- Linking HQ's internal tasks to GitHub: not built, by the owner's decision (D1, confirmed 2026-12-07). HQ tasks stay in HQ.
- Release preparation (`npm version`): not owned by the app; stays a local step (D35).
- A browser pass for keyboard order, colour contrast at 360 px and screen-reader output: the DOM and axe checks run in `npm test`, but jsdom has no layout, so these stay manual (D44, LV11).

## License

MIT
