# open.project — domain context

open.project is a GitHub-first project management tool. **GitHub is the backend.** The web
app and Discord (and later Slack, Teams, …) are *interfaces* onto the same GitHub data.

> Every action should be possible from the interface that makes the most sense, without
> creating a separate version of the underlying project data.

## Glossary

| Term | Meaning |
| --- | --- |
| **Source of truth** | GitHub. Projects V2, issues, PRs, discussions, wiki. open.project never stores copies of them (ADR 0001). |
| **Interface** | A place people act from: the web app, Discord, GitHub's own UI. All are peers. |
| **Adapter** | Code that connects one interface to the core (`packages/discord`). New chat platforms are new adapters. |
| **Gateway** | `ProjectGateway` (`packages/core`): the only code that reads and writes Projects V2. Bound to one identity. |
| **Acting identity** | Whose token a gateway uses. Interfaces act as the **user** (ADR 0003); background sinks use the **installation**. |
| **Installation** | One GitHub organisation, or user account, that has installed the open.project GitHub App. The unit of tenancy (ADR 0002). Projects V2 boards work only for organisations; a user-owned project returns 422 (decision D42). |
| **Project** | A GitHub Projects V2 board. Identified by node id (`PVT_…`); people know it as `owner` + number. |
| **Item** | A row/card in a project (`PVTI_…`). Its *content* is a draft, an issue, or a PR. The item id survives promotion. |
| **Draft** | A draft issue that lives only in the project. Used for planning without creating repo issues yet. |
| **Promote** | Convert a draft into a real issue in a chosen repository. |
| **Status** | The project's single-select "Status" field. Board columns. |
| **Discussion** | A GitHub Discussion. Where ideas, polls and decisions live *before* they become work. Poll votes have no webhook, so they are read on demand (decision D14). |
| **Convert (discussion → issue)** | An app workflow (not a single API call) that turns a decided discussion into an issue and links the two. Phase 2. |
| **Domain event** | A webhook normalized into one shape (`packages/sync`). Says *what* changed, not the new state. |
| **Invalidation** | The content-free part of a domain event sent to live feeds: kind + node ids. Clients refetch as themselves (ADR 0004). |
| **Sink** | Something that reacts to domain events: the live feed, the Discord notifier. Sinks never write to GitHub. |
| **Channel mapping** | A Discord or chat channel ↔ project link. App-owned configuration, stored in our DB. Titles appear only under the channel audience rule below. |
| **Discord link** | A Discord user ↔ GitHub user link, made via `/link` + GitHub OAuth. |
| **Board** | The web view of a Project: status columns (board tab) or all items (table tab). A Project is the GitHub object; a Board is how the app shows it. |
| **Milestone** | A GitHub repository milestone (title, due date, open or closed). It is not a Project. It belongs to one repository and is written through REST (decision D15). In this app, "project" always means a Projects V2 board. |
| **Release** | Promoting the staging branch into main through a release PR. Merging it is a human action only, and it publishes the release (ADR 0008). |
| **Release gate** | The checks a pull request must pass before it merges, evaluated on the server from `REPO_GATES` (ADR 0008). A repository without one is default-denied. |
| **Invalidation scope** | Who may receive an invalidation. Project subscribers get item invalidations without node ids, and only when they can read the content (ADR 0006). |
| **Outbox job** | The pending work for one webhook and one sink. It is written in the same transaction as the delivery row, holds ids only, and is delivered at least once (ADR 0005). |
| **Reconcile** | The six-hourly task that re-reads boards, redelivers failed deliveries that GitHub recorded, and re-checks channel mappings. It does not diff snapshots (ADR 0009). |
| **Automation rule** | A user-defined automation: one trigger, up to five actions, run as its creator (ADR 0011). |
| **Workflow** | A rule being run by the workflow task. It is not a sink. It writes to GitHub as its creator, behind a loop guard (ADR 0011). |
| **Chat channel** | A Slack or Teams incoming webhook mapped to a project, for notices out. |
| **Chat command** | A Slack slash command or Teams outgoing webhook message, run as the GitHub person linked to the chat user (ADR 0013). |
| **Chat link code** | A one-time code made in the web app and sent from chat as `link CODE`, which links that chat account. |
| **Discord schedule** | A standup or report posted to a Discord channel at a local time in a timezone, run as its creator (decision D22). |
| **Discussion link** | A record that a discussion became an issue, kept as two node ids (ADR 0001, as amended). |
| **Channel audience** | Who can see what a channel shows. A channel has many members, so it shows titles, counts and activity only for public repositories, read as the person who linked the channel. Private repositories produce no output (ADR 0007, decision D31). |
| **Tracker** | An external ticket system: Jira, Linear, or the bridge (any other tool, through its webhook). Its tickets can become GitHub items (ADR 0012). |
| **Tracker route** | One `TRACKER_ROUTES` entry. It says which tickets (provider, project, label, issue type) become which GitHub item (a draft, an issue or a discussion, on which repository or board). A ticket with no matching route is never written (default-deny). |
| **Tracker link** | A record that ties one ticket to one GitHub item. It holds ids and keys only: no titles, bodies or comments from either side. |
| **Tracker account** | A tracker person linked to a GitHub person. Ids only. Tickets that person creates are made on GitHub as that GitHub person (ADR 0003). |
| **Identity proof** | Signing in to the tracker in the same browser that is signed in to GitHub. This is how a Jira or Linear account is linked to a GitHub person (ADR 0012). |
| **Link code** | The one-time code the bridge uses to link a tracker account. It is posted as a comment on the ticket, so every reader of the ticket can see it (ADR 0012). |
| **Pending creation** | A Jira or Linear ticket that waits, as ids only, for its creator to link a tracker account. It is created on GitHub once the link exists. The bridge keeps no pending row: its creator sends the ticket again. |
| **Status category** | A ticket's status in one of three groups: `todo`, `in_progress` or `done`. Jira's status categories and Linear's workflow state types map onto them. |
| **Bridge** | The generic webhook integration for any tool that is not Jira or Linear. The tool sends signed webhooks to open.project, and open.project sends signed messages back to one URL. |
| **Owner notice** | A notice to the person who linked a Discord or chat channel, shown in the web app, when the channel stops showing titles or is removed (ADR 0007). |

## The workflow we're building toward

**Discuss → Decide → Plan → Build → Review → Release**

| Stage | GitHub primitive | Phase |
| --- | --- | --- |
| Discuss / Decide | Discussions, polls | 2 |
| Plan | Projects V2, drafts, fields, iterations | **1 (now)** |
| Build | Issues, assignees, labels, milestones | 1–2 |
| Review | Pull requests, reviews, checks | 3 |
| Everywhere | Discord adapter | 1 (tracer) → 4 |

## Layout

```
packages/core     ProjectGateway + domain types. Pure; runs in Node and the browser.
packages/sync     Webhook signature, normalization, EventProcessor (dedupe + fan-out).
packages/store    App DB: users/tokens (encrypted), sessions, Discord links, channel mappings, deliveries.
packages/discord  Slash-command handlers (framework-free), discord.js bot, notifier sink.
packages/chat     Slack and Teams: outbound notifiers and channel mapping, and inbound commands (ADR 0013).
packages/automation  Workflow rules, the engine and the runner (ADR 0011).
packages/tracker  Tracker integrations: Jira, Linear, the bridge, and the sign-in proofs (ADR 0012).
apps/server       Fastify: OAuth, JSON API, SSE live feed, webhook receivers, and the tracker routes (sign-in, links, accounts, Jira, Linear and bridge webhooks). Boots the bot.
apps/web          React board UI.
```
