# 0012. Trackers are adapters: ids only, default-deny routes, creation as the linked person

**Status:** accepted (built; live verification pending)

## Context

open.project stores no copy of GitHub project data (ADR 0001). Teams also keep their work in trackers: Jira,
Linear and other tools. They want a ticket created in a tracker to become a GitHub item, with status kept in
step, and without a second copy of the ticket.

The design has to fit the existing rules. Every write acts as the person who asked for it (ADR 0003). Sinks
read and never write to GitHub (ADR 0004). Webhooks are queued in an outbox and delivered at least once
(ADR 0005). Link codes are stored hashed (ADR 0010). The privacy rules are in `docs/privacy-and-visibility.md`.

Jira and Linear can be read back with the integration's own account, so open.project can check a ticket and
its creator. A generic tool can only send signed webhooks and receive signed messages, and its tickets can be
read only inside the webhook. The two cases need different designs, so each tracker is an adapter behind one
contract (`packages/tracker/src/types.ts`).

Operator setup is in `docs/tracker-setup.md`. The code is in `packages/tracker`, the routes are in
`apps/server/src/routes` and the migrations are `packages/store/migrations/009_trackers.sql` and
`010_owner_notices.sql`.

## Decision

1. **D50. Trackers are adapters.** Jira and Linear are native adapters (`packages/tracker/src/jira` and
   `packages/tracker/src/linear`). Any other project management tool connects through the generic bridge
   (provider `bridge`). A new native tracker adds an adapter and a provider value. The provider list is also
   in the store's `TrackerProvider` type and in the CHECK constraints of `009_trackers.sql`, so a new provider
   needs a new migration.
2. **D51. A link holds ids and keys, not ticket content.** A tracker link stores the tracker's ticket id and
   key, the ticket's web address (Jira and Linear; empty for the bridge), GitHub's node ids, the repository,
   the route key, the sync flags and the creator's GitHub id. It stores no title, description, comment or
   person's name. Ticket titles and descriptions cross once, at creation, into the GitHub item. The bridge is
   the only path where ticket content is handled in the request and never stored, queued or logged. A bridge
   link stores an empty external URL. Its link code carries the label "a tracker user" (in `tracker_link_codes`,
   for the code's 15 minutes only), and the creator's name is never stored.
3. **D52. Creation acts as the GitHub person linked to the ticket's creator (ADR 0003).** Jira and Linear
   accounts are linked by an identity proof. The person signs in to the tracker with OAuth 2.0 (Jira:
   Atlassian 3LO with scope `read:me`; Linear: scope `read`) in the same browser that is signed in to GitHub.
   The tracker says which account signed in. The proof is held in a signed cookie for ten minutes and is not
   stored on the server. The OAuth token is used once to ask who it belongs to, then discarded. The bridge has
   no identity provider, so it links with a one-time code (15 minutes) sent in a ticket comment that the tool's
   readers can see. That is a documented limitation.
4. **D53. A ticket whose creator is not linked waits seven days.** Jira and Linear tickets are kept as ids in
   `tracker_pending` and created when the creator links. The prune task drops a pending row after seven days.
   The bridge keeps nothing: the tool must send the ticket again after linking.
5. **D54. Status flows from the tracker to GitHub only for routes with `syncStatus`.** A tracker status change
   writes the board's Status field of the linked item, as the linked person. It writes to a board item only.
   It is skipped under `REPO_GATES` `denyAutomation`, and skipped on a PUBLIC board unless the route has
   `allowPublic` (D55). Without `syncStatus`, a tracker status never moves anything on GitHub.
6. **D55. PUBLIC repositories and boards need `allowPublic` on the route,** for creation and for status writes.
   The route's value is copied to the link when it is created, and the status path checks the link's copy.
7. **D56. `REPO_GATES` `denyAutomation` stops tracker writes on that repository.** Creation is refused, with
   the fixed refusal comment. Status writes and outbound messages for that repository's links are skipped and
   logged, with no comment. A draft route is not gated by `REPO_GATES`, because a draft belongs to a project,
   not a repository. The tracker checks `REPO_GATES` and nothing else. Unlike the workflow code, it has no
   built-in refusal for the repository named `potomac-hq`, so `potomac-hq` is refused by a tracker write only
   when its `REPO_GATES` entry sets `denyAutomation` to true. The owner should keep that entry set before any
   route points at it.
8. **D57. Routes are default-deny.** `TRACKER_ROUTES` is parsed and validated at boot, and a malformed route
   stops the server. A ticket that matches no route is ignored with no comment and no GitHub write. Each link
   stores its route key (provider, project, kind, repository and board). When a route is removed, or changed so
   that its key no longer exists, that link's writes stop.
9. **D58. Status has three categories: `todo`, `in_progress` and `done`.** A GitHub Status option maps by name
   pattern (`packages/tracker/src/status.ts`). Jira maps by its own status category (`new`, `indeterminate`,
   `done`). Linear maps by its workflow state type (`started`, `completed` and `canceled`; anything else is
   `todo`). A tracker transition that needs screen fields is skipped in favour of one that does not. If none is
   usable, the move fails, and the outbox retries it.
10. **D59. Outbound sync is one-way: it moves the tracker's status and adds comments, and writes nothing back to
    GitHub.** A GitHub change moves the linked ticket's category. A close, a reopen or a discussion answer also
    adds a short fixed comment (issues and discussions). Drafts get the status move but no comment. Pull requests
    are not synced: no pull request event reaches the tracker sink, and creation never links a pull request.
    Not synced: comments (until a route opts in, D68), labels, assignees, priorities, due dates, title edits after
    creation, and deletions. A
    board move to Done before the issue closes records Done with no comment, and the closing comment is then not
    repeated.
11. **D60. Webhooks are authenticated by their own secrets, not by API auth.** Jira: an HMAC-SHA256 of the raw
    body, sent as `sha256=<hex>` in `X-Hub-Signature-256` or `X-Hub-Signature`. When no signature header is sent,
    the shared secret may be sent in `X-Open-Project-Token` instead, and a signature header, when present, decides
    alone. Linear: `Linear-Signature`, the hex HMAC-SHA256 of the raw body, and the signed `webhookTimestamp` must
    be within five minutes of now. The bridge: `X-Open-Project-Signature: sha256=<hex>`, the HMAC-SHA256 of the raw
    body with `BRIDGE_SECRET`. These are webhook secrets. D25 still holds for the JSON API, which has no bearer or
    API-key auth.
12. **D61. Delivery is at least once (ADR 0005). Creation is idempotent by ticket, with one known gap.** A
    repeated created delivery for one ticket queues one job. The link is reserved before the GitHub write and
    completed after it, so a quick or concurrent retry finds the reservation and stops. A GitHub write followed by
    a failed link save can still create a second item on retry. The link is saved right after the write, and the
    failure is logged. This is documented, not hidden.
13. **D62. Owner notices.** The person who linked a Discord or chat channel is told when the channel is unmapped
    (`discord-unmapped`), or when its titles go off because they can no longer read the project
    (`discord-titles-off`, `chat-titles-off`). Notices are dismissed with `POST /api/me/notices/dismiss`. They
    hold ids and kinds only, are shown to that person only, and are kept until dismissed (`010_owner_notices.sql`).
14. **D63. Markdown is a safe subset.** Issue, pull request and discussion bodies render through
    `apps/web/src/markdown`. Raw HTML stays text, and HTML comments are removed. No image is loaded: an image shows
    as its alt text, and as a link when its address is http, https or mailto. Links are kept only for http, https
    and mailto. Character references are decoded in text only, never in a link address.
15. **D68 (amends D59). New comments sync both ways on a route with `syncComments: true`.** Off by default, and
    turning it on does not change the route key. Only new comments copy: edits and deletions do not.
    - GitHub to tracker: an `issue_comment` or `discussion_comment` created on a linked issue or discussion is read
      as the link's creator and added to the ticket as `Comment on GitHub: <url>`, then the text, cut to 30,000
      characters. Comments on pull requests and drafts never reach the tracker.
    - Tracker to GitHub: a Jira `comment_created` or a Linear `Comment` create is read through the adapter and posted
      as the GitHub person who linked the comment's author (D-link). An author who has not linked is skipped: the
      server never posts as the integration account or as anyone else. The rules for status writes apply: the
      gate, `denyAutomation`, and no PUBLIC repository unless `allowPublic`. The bridge has no comment read, so it
      does not sync comments in.
    - Loops: a comment copied to GitHub ends with `<!-- open.project:from-tracker -->` and one copied to the tracker
      starts with `Comment on GitHub:`; each side skips the other's copies. Each comment is claimed once per
      direction in `tracker_comment_syncs` (`015`), and the claim is released when the write fails, so the outbox
      retry posts it. A crash between the write and the outbox ack can still post twice, as with D61.
    - Webhooks carry ids only. The text is read at delivery time, so a comment deleted before delivery is skipped.

## Consequences

- A tracker needs an OAuth client before its creators can link: `ATLASSIAN_CLIENT_ID` and
  `ATLASSIAN_CLIENT_SECRET` for Jira, or `LINEAR_CLIENT_ID` and `LINEAR_CLIENT_SECRET` for Linear (D52). Until it
  has one, a new creator is refused with a comment. A creator who is already linked is not affected.
- A bridge link is weaker than a tracker link. Its code sits in a comment that the tool's readers can see, and
  anyone who can read the ticket can use it for 15 minutes. The bridge keeps no ticket content, so a ticket made
  before linking must be sent again by the tool (D51, D53).
- The `tracker-inbound` job writes to GitHub as the linked person: it creates the item, and it sets board status
  for a route with `syncStatus`. ADR 0004 section 2 says sinks never write to GitHub. This job is not a sink, and
  it is a tracker job in the same way a workflow is (ADR 0011). The exception is recorded here so that ADR 0004
  can be amended or the job moved under ADR 0011's rules. The write is always made as the linked person (ADR 0003),
  never with the installation token.
- An outbox job can retry a GitHub write after a crash (D61, ADR 0005).
- A second read of GitHub happens on every job, with no cache, by decision. Each job spends rate budget.
- Pending tickets and their ids are kept for seven days (D53). Links and accounts are kept until they are removed.
- A new native tracker costs an adapter, a provider value, a migration, route parsing, and webhook and sign-in
  routes.

### Known limits

Each of these is a decision, not a hidden bug.

- **Duplicate items (D61).** A GitHub item can be duplicated when its creation response is lost, or when the
  process dies after the write and before the link's ids are stored. The reservation (the link row written before
  the write) stops a quick or concurrent retry. After five minutes a stale reservation is replaced, so a lost
  response can still duplicate then. Creation never searches GitHub for an existing item, of any kind, so the
  reservation and the stored ids are the only guard.
- **Outbound messages.** A crash between recording a category and sending it loses that one message, and the next
  change corrects the state. A crash after the item is created can lose its remote link and its created comment.
- **Racing writes.** Inbound and outbound status writes can race in a narrow window. At most one closing comment
  repeats.
- **Done before close.** A board move to Done before the issue closes records Done with no closing comment, and
  the closing comment is then not repeated.
- **The bridge cannot be read back.** Its category moves are decided from the link's last recorded category, so a
  change made by hand in the tool is not seen until the next inbound event.
- **The bridge's code.** It sits in a ticket comment that the tool's readers can see. Logout does not spend it,
  so it works until it expires after 15 minutes.
- **403 with no retry hint.** A 403 without a retry hint counts as no access (`packages/tracker/src/access.ts`), so
  a status write is logged and dropped, and a creation is refused with the access comment. Neither is retried. Core maps a GraphQL `FORBIDDEN` error to a 403 with no hint
  (`packages/core/src/graphql.ts`), so a secondary-limit refusal that arrives that way is treated as no access.
- **`syncStatus` and the initial status.** When `syncStatus` is set, the ticket's current state wins over the
  route's `initialStatus`.
- **Pull requests.** They are not linked and not synced (D59).

## Live verification

Nothing in this list has been checked against a live tracker. None of it is claimed as passed.

- Not yet verified: the Jira webhook headers (`X-Hub-Signature` and `X-Hub-Signature-256`, and the Jira Automation
  header `X-Open-Project-Token`), and the body Jira sends for an issue created and an issue updated.
- Not yet verified: the Jira transitions call with `expand=transitions.fields`, the remote link and comment
  responses, and `/myself`.
- Not yet verified: the Atlassian OAuth token exchange and `/me`.
- Not yet verified: the Linear webhook fields (`action`, `type`, `data.id`, `updatedFrom.stateId`, `actor.id`,
  `webhookTimestamp`).
- Not yet verified: Linear's answer for an issue that does not exist (the server reads a GraphQL error whose
  message contains "not found" as absence).
- Not yet verified: the Linear OAuth viewer query.
- Not yet verified: the bridge with a real Zapier or Make scenario, in both directions.
- Not yet verified: the end-to-end test against a sandbox organisation and a sandbox Jira project (and a Linear
  team), covering creation, status both ways, and the closing comment.
