# Privacy and visibility

This page lists the rules open.project follows for what it stores, what it shows, and who can see it.
Each rule names where it is enforced, so a reviewer can check the code against it. The rules come from
ADR 0003, ADR 0004 and the ADRs that amend them (ADR 0006, 0007, 0010, 0011).

Decision numbers (D1 to D49) refer to the owner's decision list for this build. Where a decision governs
a rule, it is named in the rule.

## What is stored

open.project stores only what GitHub cannot represent (ADR 0001, as amended):

- Sessions and Discord link codes, as SHA-256 only (rule 11).
- Sealed GitHub user tokens and sealed chat webhook URLs (rule 11).
- Discord and chat channel mappings, and Discord schedules.
- Discussion-to-issue links, as two node ids.
- Automation rules and their run log.
- The webhook delivery ledger and outbox jobs, with ids and kinds only (rule 4).
- Installation status.
- Tracker links, pending tracker tickets, tracker accounts and link codes: ids, keys, ticket web addresses and link
  settings only (rules 31 to 37; ADR 0012).

It does not store titles, bodies, comments, reviews, actor logins, or repository names in its job queue.
It stores no history of GitHub data (ADR 0009, decision D6).

In the browser, the web app keeps one small record in local storage so it can offer the last places again: the last
owner, repository and board, and up to six recent places. These are addresses only (owner, repository name, project
number), the same ones the browser's history holds. No title or other GitHub content is kept, the server never sees
the record, and signing out clears it (`apps/web/src/recent.ts`).

## Rules

| # | Rule | Where it is enforced |
| --- | --- | --- |
| 1 | A repository event reaches a live feed only for a user with read access (non-null `viewerPermission`). The check runs every 5 minutes. Streams close on logout and on a failed check. | live feed, access checks |
| 2 | A project-item invalidation carries no node id. It reaches a subscriber only when the content is readable as that subscriber (5-minute cache). | live feed (ADR 0006, decision D10) |
| 3 | Discord and chat output (titles, counts, activity) appears only for public repositories. It is read as the linking person. Private repositories produce no output on any channel, not even generic text. No output after the linker loses access. | channel notifiers (ADR 0007, decision D31) |
| 4 | Job rows hold ids, kind, subject, action, installation id and owner login. They never hold titles, bodies, URLs, actor logins or repository names, and sinks receive only those ids. | event normalizer, job store |
| 5 | Sinks never write to GitHub. Automation runs as a workflow under its creator's token (ADR 0004, ADR 0011). Discord buttons and chat actions act as the person (ADR 0003). | sinks, workflow task |
| 6 | Any public content (issue, PR, comment, review, discussion, label, milestone, changelog PR) shows a visibility warning and needs confirmation first. The server checks `visibilityConfirm` against `repository.visibility` and refuses a mismatch with 422. Unknown visibility blocks confirmation. | web components, Discord confirmations, routes |
| 7 | Merges and releases are checked on the server. A merge into `main` comes only from `staging`, with a typed version, and only from a login in `mainMergers`. `expectedHeadOid` is required. No automation merges. Discord refuses `main` (decision D38). | pull routes, gates (ADR 0008) |
| 8 | `/project use`, `/standup`, `/report` and channel removal need the invoker's Manage Channels permission. Commands state the requirement. | Discord interactions |
| 9 | A mapping setter must be able to read the project. Every send re-checks the linker's read (5-minute cache). Reconcile flags a mapping whose linker lost access. | channel mappings, reconcile |
| 10 | Logs drop query strings for the OAuth callback and login routes. They drop cookie and authorization headers. They never log link codes or OAuth codes. | logging |
| 11 | Session ids and link codes are stored as SHA-256. Chat webhook URLs and OAuth tokens are sealed with versioned AES-256-GCM (ADR 0010). | store, sealing |
| 12 | A webhook signature is checked on the raw bytes first. Only then is the delivery recorded and queued, before any sink runs (ADR 0005). | webhook route, processor |
| 13 | Installation identities are read-only by construction. A mutation sent through a read gateway is refused. | core gateways |
| 14 | Every route body is validated against a JSON schema with no extra properties. GitHub ids are checked by pattern. Every item route checks that the item belongs to the project in the path, and that the caller can read the project. | route validation, `assertItemInProject` |
| 15 | Rate limits: a ceiling of 80 percent of the 5,000-point hourly limit per installation and per user. Secondary limits pause the principal. Per-user mutations 60 a minute. Content budget 500 an hour. Per-user reads 120 a minute. | budgets, rate limiter (`docs/operations.md`) |
| 16 | Errors never return a stack trace or a raw GitHub body. Unknown errors return "Internal error". | error mapping |
| 17 | Every mutation requires `application/json` and an app origin (or a same-origin fetch metadata header). Cookies are `SameSite=Lax`. No mutation uses GET. | request parsing, origin check |
| 18 | Discord custom ids carry node ids only, never secrets. Each operation re-reads its target as the clicking person. Drafts live in process for 10 minutes (decision D27). | custom ids, draft store |
| 19 | A workflow runs as its creator. Edits and deletes need the creator. No trigger is a project-item event, so a rule cannot trigger itself (ADR 0011). | workflow engine |
| 20 | Live feed and Discord output never name the actor (decision D8). | notifiers |
| 21 | `TOKEN_ENCRYPTION_KEY_PREVIOUS` is tried when opening a sealed value. New seals use the current key. | sealing |
| 22 | Every item route checks that the item belongs to the project in the path (`promote`, `assign-me`, `archive`, `unarchive`, `delete`, and the rest). | route handlers, `assertItemInProject` |
| 23 | Rendered public text (issues, PR descriptions, reviews, discussion bodies and comments, changelog text) passes a sanitiser. It allows no raw HTML and no `javascript:` or `data:` links. Links get `rel="noopener noreferrer"`. The app ships a Content-Security-Policy. | web markdown component, server headers |
| 24 | Discord posts set `allowed_mentions` to parse nothing. Slack control tokens and Teams markdown are escaped, so `@everyone` and `<!channel>` stay inert. | notifier, chat formatting |
| 25 | Secrets never reach `last_error`, logs or a reply. Errors map to fixed text with the status code. | sinks, error mapping, logging |
| 26 | A Discord "start a discussion" quote is the clicker's own message, unless the clicker confirms that the author's words will become public. A channel mapped to a non-public repository is refused. | Discord actions |
| 27 | A cross-repository pull request fails `release-head`, so a fork branch named `staging` cannot release. | gates |
| 28 | A missing or malformed `REPO_GATES` entry refuses merges and PR creation into the default branch (default-deny). A malformed value stops boot. | config, gates |
| 29 | potomac-hq is never written by automation. `denyAutomation` and the write denials (`denyWrites`) block labels, milestones, branches and settings on it (decision D40). | workflow task, gates |
| 30 | Logout and `/unlink` disable the person's rules and schedules, with a reason. Their sealed token is deleted when no session or rule needs it. | auth, Discord, store |
| 31 | Tracker writes carry fixed text: the comments in `packages/tracker/src/create.ts`, `link.ts` and `sink.ts`, with the GitHub item's kind, number and URL. No ticket title, description, comment or person's name goes back to a tracker. Ticket content crosses into GitHub once, at creation. | tracker create and sink (ADR 0012, D51, D59) |
| 32 | A tracker link holds the tracker's ticket id and key, the ticket's web address (Jira and Linear only), GitHub's node ids, the repository and route key, the sync flags, and the creator's GitHub id. It holds no title, description, comment or person's name. | `tracker_links` (migration 009; ADR 0012, D51) |
| 33 | The bridge stores no ticket content. Its webhook is handled in the request and is not queued, logged or stored. Its link has an empty URL, and its link code shows the label "a tracker user". | bridge intake and create (ADR 0012, D51) |
| 34 | A sign-in proof is not stored on the server. A Jira or Linear sign-in leaves a signed cookie in the browser that signed in, for ten minutes, bound to that GitHub session. The OAuth token is used once and discarded. | OAuth and auth routes (ADR 0012, D52) |
| 35 | Tracker writes into a PUBLIC repository, or onto a PUBLIC board, need `allowPublic` on the route, both for creation and for status writes. | create and update (ADR 0012, D55) |
| 36 | Every tracker job reads GitHub again, as the linked person, with no cached result. The 5-minute caches of rules 1 and 3 do not apply to tracker jobs. | sink, update and create (ADR 0012, D59) |
| 37 | Tracker writes obey `REPO_GATES`. `denyAutomation` refuses creation on that repository, and skips its status writes and outbound messages. A draft has no repository and is not gated. The tracker has no built-in refusal by repository name, so a repository such as `potomac-hq` is refused only through its own entry. | create, update, sink and gates (ADR 0012, D56) |

## Who sees what

- **A web user** sees what GitHub lets them see, because every read and write uses their own token
  (ADR 0003). open.project adds no permission table of its own.
- **A live-feed subscriber** sees invalidations only (kind, and node ids only where readable). The
  client refetches through the API as the subscriber (ADR 0004, ADR 0006).
- **A Discord or chat channel** sees titles, counts and activity only for public repositories. The
  link's owner must still be able to read the project (ADR 0007).
- **The owner's operations** see ids and counts in the job queue and the logs, never content.

## Public repositories

potomac-hq is a public repository. Everything the app writes there is public. The visibility warning
(rule 6) appears before every such write, and Discord and chat show its titles because it is public
(rule 3). Discussions are disabled there (decision D23).
