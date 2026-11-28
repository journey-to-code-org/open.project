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

Change a card on github.com and the web board refreshes and the Discord channel is notified.
Add a draft in Discord and it appears on github.com and on the web board.

## How it works

```
 web app ─┐                         ┌─▶ live feed (SSE invalidations) ─▶ web app
 Discord ─┼─▶ act as the user ─▶ GitHub ─▶ webhooks ─▶ EventProcessor ─┤
 github.com ─────────────────────────┘                          └─▶ Discord notifier ─▶ channels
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

1. **Projects** *(in progress)*: drafts, status, promote ✅ · assignees, labels, milestones, iterations, custom fields
2. **Discussions**: browse, participate, polls (vote from web/Discord), convert discussion → issue with linked history
3. **Pull requests**: dashboard, review workspace, inline comments, approve/request changes, checks, merge
4. **Discord, fully**: message context menus ("start a discussion from this"), poll buttons, PR quick actions, standups/reports
5. **More**: epics via sub-issues, sprint planning, analytics, a Slack/Teams adapter, explicit automation workflows

Engineering follow-ups: background job queue for sinks, periodic reconciliation for missed
webhooks, delivery-ledger pruning, rate-limit budgeting per installation.

## License

MIT
