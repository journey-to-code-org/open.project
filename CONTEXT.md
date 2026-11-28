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
| **Installation** | One org or user that has installed the open.project GitHub App. The unit of tenancy (ADR 0002). |
| **Project** | A GitHub Projects V2 board. Identified by node id (`PVT_…`); people know it as `owner` + number. |
| **Item** | A row/card in a project (`PVTI_…`). Its *content* is a draft, an issue, or a PR. The item id survives promotion. |
| **Draft** | A draft issue that lives only in the project. Used for planning without creating repo issues yet. |
| **Promote** | Convert a draft into a real issue in a chosen repository. |
| **Status** | The project's single-select "Status" field. Board columns. |
| **Discussion** | A GitHub Discussion. Where ideas, polls and decisions live *before* they become work. |
| **Convert (discussion → issue)** | An app workflow (not a single API call) that turns a decided discussion into an issue and links the two. Phase 2. |
| **Domain event** | A webhook normalized into one shape (`packages/sync`). Says *what* changed, not the new state. |
| **Invalidation** | The content-free part of a domain event sent to live feeds: kind + node ids. Clients refetch as themselves (ADR 0004). |
| **Sink** | Something that reacts to domain events: the live feed, the Discord notifier. Sinks never write to GitHub. |
| **Channel mapping** | A Discord channel ↔ project link. App-owned configuration, stored in our DB. |
| **Discord link** | A Discord user ↔ GitHub user link, made via `/link` + GitHub OAuth. |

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
apps/server       Fastify: OAuth, JSON API, SSE live feed, webhook receiver. Boots the bot.
apps/web          React board UI.
```
