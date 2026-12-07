# Tracker setup: Jira, Linear and other tools

This guide is for the person who runs the open.project server, and for the people who use Jira, Linear or another
tool with it. It sets up the tracker integration described in ADR 0012.

Every variable name, route, status code and message in this guide is copied from the code. The steps in the
vendors' consoles are not checked against a live tenant yet (section 13). Menu names in those consoles change, so
read them as the intent, not as exact labels.

## 1. What it does, and four words

open.project can create a GitHub item from a ticket that someone creates in Jira, Linear or another tool. The
item is created as the GitHub person who made the ticket, so GitHub decides what that person may do. After that,
the item's board status and the ticket's status can be kept in step, and a short comment is added when the item
closes or reopens. A route can also copy new comments both ways (`syncComments`). Labels, assignees, due dates and
later edits are not synced. The server stores ids,
keys, ticket web addresses and link settings, not ticket content.

Four words are used throughout:

- **Route**: a line in `TRACKER_ROUTES`. It says which tickets become GitHub items, what kind of item they become,
  where the item goes, and what is allowed. No route, no write.
- **Link**: the record that ties one ticket to one GitHub item and to the person who created the ticket.
- **Account**: the record that ties one tracker account to one GitHub person. For Jira and Linear it is the
  tracker's account id, proven by a sign-in. For the bridge it is the tool's user id, linked with a one-time code.
- **Pending**: a ticket whose creator has no account yet. It waits for seven days and is created when the creator
  links.

## 2. Before you start

- **The public URL.** `PUBLIC_URL` is the address people reach the server at. The tracker sign-in returns there, so
  it must be `https://` (or `http://localhost` for development). The server refuses to start when
  `ATLASSIAN_CLIENT_ID` or `LINEAR_CLIENT_ID` is set and `PUBLIC_URL` is neither https nor localhost. In production
  (`NODE_ENV=production`) it must not be localhost.
- **Groups.** Each tracker's variables are a group. Set all of a group or none of it. Setting one variable without the
  rest stops the server at boot, and the error names the missing one.
- **The variables are not in `.env.example` yet.** The server's error messages say "see .env.example" for them. Use
  this guide for the names.
- **Database.** Apply the migrations with `npm run db:migrate`. `009_trackers.sql` creates the tracker tables, and
  `010_owner_notices.sql` creates the owner notices (docs/operations.md). In production, `DATABASE_URL` is required.
  The in-memory store forgets links, pending tickets and link codes on restart.

## 3. Set up Jira

### 3a. The integration account and its API token

Use a Jira account that the integration will act as. Create an API token for it, then set:

| Variable | Required | What it is |
| --- | --- | --- |
| `JIRA_BASE_URL` | yes | The site, for example `https://acme.atlassian.net`. Must be https. http is allowed only for `localhost` and `127.0.0.1`, for tests. |
| `JIRA_EMAIL` | yes | The integration account's email. |
| `JIRA_API_TOKEN` | yes | The integration account's API token. |
| `JIRA_ACCOUNT_ID` | no | The account's Jira accountId. If it is not set, the server looks it up once with `GET /rest/api/3/myself`. It is used to recognise and skip the integration's own changes. |

The account must be able to read the issues in each project that a route covers, change their status, add comments
and add remote links. Those are the calls the server makes.

### 3b. The webhook

Set `JIRA_WEBHOOK_SECRET` to a long random value. Then use one of these two ways to send events.

**Option 1, a Jira Cloud webhook.** In Jira's webhook settings, add a webhook with:

- URL: `https://<public URL>/webhooks/jira`
- Secret: the value of `JIRA_WEBHOOK_SECRET`
- Events: issue created and issue updated, plus comment created for a route with `syncComments`

Jira then signs each request. The server checks the `X-Hub-Signature-256` or `X-Hub-Signature` header, whose value
is `sha256=` followed by the HMAC-SHA256 of the raw body, keyed with the secret.

**Option 2, a Jira Automation "Send web request".** Automation cannot sign requests, so it sends the secret in a
header instead:

- URL: `https://<public URL>/webhooks/jira`, method POST
- Header: `X-Open-Project-Token` with the value of `JIRA_WEBHOOK_SECRET`
- Header: `Content-Type: application/json`
- Body: the native fields listed below

The server reads the Jira webhook body in its native shape. It reads these fields:

- `webhookEvent`: `jira:issue_created`, or `jira:issue_updated`
- `issue.id`: the issue's id
- For an update: `changelog.items`, with an item whose `field` is `status` (case-insensitive)
- `changelog.id`, or else `timestamp`: identifies one change
- `user.accountId`, or else `initiator.accountId`: the person who acted

An event with any other `webhookEvent`, an update with no status change, or a body in any other shape is ignored.
The server answers `202` with `{"result":"ignored"}`. There is no separate flat format.

Two rules to know:

- If a request carries `X-Hub-Signature` or `X-Hub-Signature-256`, only that signature is checked. The token header
  is used only when no signature header is sent.
- A body that is not JSON gets `400` `{"error":"invalid json"}`, after the signature check.

### 3c. The sign-in app (needed to link Jira accounts)

Create an OAuth 2.0 (3LO) integration at developer.atlassian.com. Give it the `read:me` scope, and the callback URL
`https://<public URL>/auth/tracker/callback`. Then set:

- `ATLASSIAN_CLIENT_ID`
- `ATLASSIAN_CLIENT_SECRET`

**Until both are set, Jira linking is off.** A new Jira ticket from a creator who is not linked is refused, and nothing is
kept. The server comments on the ticket with:

> Not created on GitHub: linking Jira accounts is not set up on this server. Ask the open.project administrator to set it up, then create the ticket again.

Creators who are already linked are not affected. The sign-in client and the Jira adapter are separate: you need
both for Jira to work end to end.

## 4. Set up Linear

### 4a. The API key

Set `LINEAR_API_KEY` to the key of the integration's Linear user. The server sends it in the `Authorization` header,
without "Bearer", as Linear requires for API keys.

### 4b. The webhook

In Linear's webhook settings, add a webhook with:

- URL: `https://<public URL>/webhooks/linear`
- Resource: Issues (create and update events), plus Comments for a route with `syncComments`
- Signing secret: copy the secret that Linear shows into `LINEAR_WEBHOOK_SECRET`.

Linear sends `Linear-Signature`, which is the hex HMAC-SHA256 of the raw
body. The body also carries `webhookTimestamp` (milliseconds). The server refuses the request when that timestamp is
more than five minutes from the server's clock.

The server reads these fields: `type` (`Issue`, or `Comment`), `action` (`create`, or `update` with `updatedFrom.stateId`
for a status change), `data.id`, and `actor.id`. For a `Comment` create it reads `data.id`, `data.issueId` and
`data.userId`; the comment's text is fetched later, not taken from the webhook. Other events are ignored (`202` with `"ignored"`).

### 4c. The OAuth application (needed to link Linear accounts)

Create a Linear OAuth application with the redirect URL `https://<public URL>/auth/tracker/callback` and the scope
`read`. Then set:

- `LINEAR_CLIENT_ID`
- `LINEAR_CLIENT_SECRET`

Until both are set, Linear linking is off. A creator of a new Linear ticket is told this, and the ticket is not kept:

> Not created on GitHub: linking Linear accounts is not set up on this server. Ask the open.project administrator to set it up, then create the ticket again.

## 5. Set up the bridge for any other tool

The bridge connects a tool that can send and receive signed webhooks. Set both variables, or neither:

| Variable | What it is |
| --- | --- |
| `BRIDGE_SECRET` | The HMAC key that signs inbound webhooks and outbound messages. |
| `BRIDGE_OUTBOUND_URL` | The one URL every outbound message is posted to. Must be https. http is allowed only for `localhost` and `127.0.0.1`. |

Setting one of them alone stops the server at boot.

**Plainly:** a bridge link is weaker than a Jira or Linear link. The bridge cannot read a ticket back, and its
link code sits in a ticket comment that the tool's readers can see. Use the bridge where those readers are trusted.
The bridge keeps no ticket content, so a ticket created before its creator links must be sent again.

### 5a. Inbound: the tool sends events to open.project

`POST https://<public URL>/webhooks/bridge`, with `Content-Type: application/json`.

Sign the exact bytes of the body. The header `X-Open-Project-Signature` is `sha256=` followed by the hex
HMAC-SHA256 of the raw body, keyed with `BRIDGE_SECRET`. Sign the body as it is sent, not a re-serialised copy.

A ticket created:

```json
{
  "event": "ticket.created",
  "eventId": "evt-2026-11-29-0001",
  "actor": { "id": "user-42", "name": "Ana" },
  "ticket": {
    "id": "t-1001",
    "key": "PRODUCT-7",
    "url": "https://tool.example.com/tasks/1001",
    "project": "PRODUCT",
    "summary": "Export button fails on Safari",
    "description": "Open the report and press Export.",
    "type": "Bug",
    "labels": ["web", "urgent"],
    "status": "To do",
    "category": "todo",
    "creator": { "id": "user-42", "name": "Ana" }
  }
}
```

A status change:

```json
{
  "event": "ticket.status_changed",
  "actor": { "id": "user-42" },
  "ticket": {
    "id": "t-1001",
    "key": "PRODUCT-7",
    "url": "https://tool.example.com/tasks/1001",
    "project": "PRODUCT",
    "summary": "Export button fails on Safari",
    "status": "Done",
    "category": "done"
  }
}
```

The fields and their limits (`packages/tracker/src/bridge/webhook.ts`):

| Field | Required | Limit and rule |
| --- | --- | --- |
| `event` | yes | `ticket.created` or `ticket.status_changed`. Any other name answers `200` `{"result":"processed"}` and does nothing. |
| `eventId` | no | At most 200 characters. Blank or null counts as absent. |
| `actor.id` | yes | At most 200 characters. The tool's id for the person who acted. |
| `actor.name` | no | Not stored. |
| `ticket.id` | yes | At most 200 characters. The tool's id for the ticket. |
| `ticket.key` | yes | At most 200 characters. A human key such as `PRODUCT-7`. |
| `ticket.url` | yes | An http or https address, at most 2000 characters. It appears in the GitHub item's body. |
| `ticket.project` | yes | Letters, digits, `_` and `-`, at most 64. Must match a route's `project`, ignoring case. |
| `ticket.summary` | yes, may be empty | At most 1000 characters. It becomes the GitHub title, cut to 256 characters. An empty summary makes the key the title. |
| `ticket.description` | no | At most 60000 characters. It becomes the GitHub body, after a line with the key and URL. |
| `ticket.type` | no | Matched against a route's `issueTypes`, ignoring case. |
| `ticket.labels` | no | At most 50 strings. Matched against a route's `requireLabel`, ignoring case. |
| `ticket.status` | no | The status name. It is not used to decide the category. |
| `ticket.category` | yes for `ticket.status_changed`; optional for `ticket.created` | `todo`, `in_progress` or `done`. A created ticket without one is `todo`. |
| `ticket.creator.id` | yes for `ticket.created` | At most 200 characters. Only the creator's own creation event creates an item. |
| `ticket.creator.name` | no | Not stored. |

Responses the sender must expect (`apps/server/src/routes/tracker-webhooks.ts`):

| Status | Body | Meaning | What the sender does |
| --- | --- | --- | --- |
| `200` | `{"result":"processed"}` | Handled. This includes a refusal, which posts its own comment on the ticket, and an unknown event name. | Nothing. |
| `400` | `{"error":"invalid body"}` | The body is not JSON, or a field fails the rules above. A body that is not JSON gets `400` before its signature is checked. | Fix the body. Do not resend it unchanged. |
| `401` | `{"error":"bad signature"}` | The signature does not match the body and `BRIDGE_SECRET`. | Fix the secret or the signing. Do not resend it unchanged. |
| `404` | `{"error":"tracker not configured"}` | `BRIDGE_SECRET` and `BRIDGE_OUTBOUND_URL` are not both set. | Ask the operator. |
| `503` | `{"error":"processing failed, send again"}` | The server failed while handling the event. | Send the same message again. |

The bridge handles an event in the request, and nothing is queued. A `503` tells the sender to try again. A network error
or a timeout is the sender's own case, and it should send the message again too.

### 5b. Outbound: open.project sends messages to the tool

Each message is a `POST` to `BRIDGE_OUTBOUND_URL`, with:

- `Content-Type: application/json`
- `X-Open-Project-Event`: the event name, one of the three below
- `X-Open-Project-Signature`: `sha256=` followed by the hex HMAC-SHA256 of the raw body, keyed with `BRIDGE_SECRET`

Redirects are not followed. A send times out after 10 seconds.

The three messages:

```json
{"event":"ticket.category","ticket":{"id":"t-1001"},"category":"done","reason":"closed","github":{"kind":"issue","number":12,"url":"https://github.com/acme/widgets/issues/12"}}
```

- `category` is `todo`, `in_progress` or `done`.
- `reason` is `status`, `closed`, `merged`, `reopened` or `answered`. Only `status`, `closed`, `reopened` and `answered`
  are sent in practice, because pull requests are not linked (section 8).
- `github.kind` is `draft`, `issue`, `pull_request` or `discussion`. `number` and `url` are null for a draft.

```json
{"event":"ticket.comment","ticket":{"id":"t-1001"},"text":"GitHub issue #12 was closed: https://github.com/acme/widgets/issues/12"}
```

```json
{"event":"ticket.link","ticket":{"id":"t-1001"},"url":"https://github.com/acme/widgets/issues/12","title":"GitHub issue #12"}
```

The `ticket.comment` text is one of the fixed texts in section 10, or a link code comment. It never contains a ticket
title or description.

What the receiver must do: answer any `2xx` to accept a message. Any other answer, a redirect, a timeout or a
network error is treated as a failed send. The outbox then retries it with backoff, and marks it dead after
`OUTBOX_MAX_ATTEMPTS` failures (default 8; docs/operations.md). Fix the receiver rather than wait for the retries.

To verify the signature, compute the expected value from the exact body bytes and compare it in constant time.
For example, in Node.js:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

// rawBody is the exact body as received, before any JSON parsing.
// received is the value of the signature header.
export function signatureOk(secret, rawBody, received) {
  const expected = "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(received ?? "").trim().toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
```

### 5c. A Zapier or Make recipe, in words (not verified)

Both tools need a step that computes an HMAC, because a plain webhook step usually cannot compute one. Check the current
documentation of the tool for the function or code step that does that. The steps are:

- **Zapier, inbound.** Trigger on the tool's new or changed ticket. A code step builds the JSON body above and signs
  it with `BRIDGE_SECRET`, kept in the Zap's secrets. A webhook step POSTs the body to
  `https://<public URL>/webhooks/bridge` with `X-Open-Project-Signature`. A `503` means send again.
- **Zapier, outbound.** A catch-hook trigger receives open.project's POST. A code step checks the signature, then
  branches on `X-Open-Project-Event`: move the ticket for `ticket.category`, add the comment for `ticket.comment`, and
  attach the link for `ticket.link`.
- **Make.** The same steps as modules: a module that builds the body and signs it, an HTTP module that POSTs it, and a
  webhook module that receives the outbound messages.

## 6. Routes (`TRACKER_ROUTES`)

`TRACKER_ROUTES` is a JSON array. Unset or empty means no routes, so no ticket is ever written. Each entry is one
route. The first route whose provider, project, label and issue type all match a ticket is the one used.

| Field | Required | Default | Rule |
| --- | --- | --- | --- |
| `provider` | yes | none | `jira`, `linear` or `bridge`. The provider must be set up. |
| `project` | yes | none | A Jira project key or a Linear team key: a letter, then up to 31 letters, digits or `_`. For `bridge`, letters, digits, `_` and `-`, up to 64. Stored in upper case. |
| `kind` | yes | none | `issue`, `draft` or `discussion`. |
| `repository` | `issue` and `discussion`: yes. `draft`: must be absent. | `null` | `owner/name`. |
| `githubProject` | `draft`: yes. `issue`: optional. `discussion`: must be absent. | `null` | An object: `{"owner": "<GitHub login>", "number": <positive whole number>}`. |
| `initialStatus` | no | `null` | A Status option name on the board, 1 to 80 characters. Needs `githubProject`. |
| `discussionCategory` | `discussion`: yes. Other kinds: must be absent. | `null` | The discussion category's name, 1 to 80 characters. |
| `requireLabel` | no | `null` (every ticket) | The ticket must carry this label, 1 to 255 characters, ignoring case. |
| `issueTypes` | no (Jira and bridge only) | `null` (every type) | 1 to 20 names of 1 to 80 characters, ignoring case. Not allowed for `linear`. |
| `allowPublic` | no | `false` | Allows creation on, and status writes to, a PUBLIC repository or board (section 11). |
| `syncStatus` | no | `false` | Lets a tracker status change move the board's Status field (section 8). |
| `syncComments` | no | `false` | Copies new comments both ways between the ticket and the issue or discussion (section 8). Jira and Linear only; the bridge ignores it inbound. |

Unknown keys are an error. The three kinds:

- **`issue`** needs `repository`. `githubProject` puts the issue on a board. Without a board there is no board status,
  so only close and reopen sync.
- **`draft`** needs `githubProject` and no `repository`. A draft belongs to a project, so `REPO_GATES` does not gate
  it.
- **`discussion`** needs `repository` and `discussionCategory`, and no `githubProject`, because discussions cannot join
  boards. So `syncStatus` has nothing to write to. Answer, close and reopen sync.

A malformed `TRACKER_ROUTES` stops the server at boot. The errors are `TRACKER_ROUTES must be a JSON array`, or
`TRACKER_ROUTES[<index>]: <reason>`, and a route for a provider that is not set up says `<provider> is not configured`.

Example 1, an issue on a board, with status synced in both directions:

```json
[
  {
    "provider": "jira",
    "project": "PHQ",
    "kind": "issue",
    "repository": "acme/widgets",
    "githubProject": { "owner": "acme", "number": 3 },
    "initialStatus": "Backlog",
    "requireLabel": "open-project",
    "issueTypes": ["Bug", "Task"],
    "allowPublic": false,
    "syncStatus": true
  }
]
```

Example 2, a draft on a board, for a Linear team:

```json
[
  {
    "provider": "linear",
    "project": "ENG",
    "kind": "draft",
    "githubProject": { "owner": "acme", "number": 4 },
    "syncStatus": false
  }
]
```

## 7. For the people who link

Linking connects your GitHub account to your Jira, Linear or other-tool account. It is needed once. Until you link,
the tickets you create are kept (for seven days) or, for the bridge, not created.

### Jira or Linear

1. Create a ticket in a project or team that a route covers. If the route asks for a label or an issue type, the
   ticket must carry it.
2. open.project comments on the ticket with a link. Only the creator's own ticket gets this comment.
3. Open the link in the browser where you use GitHub. Sign in to GitHub if asked.
4. Sign in to Jira (or Linear) as the same person. The browser returns to open.project.
5. Check the banner. It names the tracker account you just used. Press **Link my Jira account** (or
   **Link my Linear account**). Press **Cancel** if the name is not yours.
6. Do all these steps in one browser. A sign-in that returns to another browser is refused.

Only follow the link if you created the ticket. The link binds the tracker account that signs in, so it can only
link the person who signs in to that account.

### The bridge (another tool)

1. Create the ticket in the tool. The tool passes on open.project's comment, which holds a link.
2. Open the link and sign in to GitHub.
3. The banner says that a tool user asked to act as your GitHub account. Link only if you created that ticket, then
   press **Link my other tool account**.
4. Send the ticket again from the tool. The ticket is created on GitHub only then, because the bridge keeps nothing.

### What each result means

| On screen | What happened | What to do |
| --- | --- | --- |
| "You signed in to Jira as \<name\>. Link that account to your GitHub account (\<login\>)?" | The Jira sign-in worked. Nothing is linked yet. | Press the button, or Cancel. |
| "Account linked." | The account is linked, and no earlier ticket was waiting. | Nothing. |
| "Account linked. Tickets you created before now are being created on GitHub." | Linked, and earlier tickets are being created. | Wait for them to appear. |
| "Account linked. Send tickets created before linking again from the tool." | The bridge account is linked. | Send the ticket again from the tool. |
| "Nothing was linked." | You pressed Cancel. | Nothing. |
| "That tracker link expired. Create the ticket again to get a new one." | The sign-in or code is too old (10 minutes for a Jira or Linear sign-in, 15 minutes for a bridge code), or it was already used. | Create the ticket again. |
| "That tracker account is already linked to another GitHub account." | Another GitHub account holds this tracker account (HTTP `409`). | The GitHub person who holds it must unlink it first (below). |
| "The account could not be linked. Try again." | Another failure. | Press Try again. |
| "Could not check the tracker link. Try again." | The check for the waiting link failed. | Press Try again. |

**`409`: the account belongs to someone else.** A tracker account can be linked to one GitHub account only. Its holder
must unlink it first. The holder can do that in the web app, on the project settings page, under **Tracker accounts**,
with **Unlink Jira** (or Linear, or Other tool). The same person can also call `DELETE /api/tracker/accounts/:provider`
with `:provider` set to `jira`, `linear` or `bridge`. The server does not say which GitHub account holds the tracker
account.

Unlinking stops tickets that you create in that tracker from reaching GitHub, and stops your status changes from
syncing, until you link again. Tickets already created stay as they are.

## 8. What syncs and what does not

| Direction | Item | Synced? | Notes |
| --- | --- | --- | --- |
| Tracker to GitHub | Title and description of a new ticket | Yes, once, at creation | The title is cut to 256 characters. The body starts with `Created from <key>: <url>`, then the description, cut to 65,000 characters. |
| Tracker to GitHub | Status after creation | Only with `syncStatus: true` | Writes the board's Status field, on a board item only, as the linked person. Skipped under `denyAutomation`, and on a PUBLIC board or repository unless `allowPublic` is set. |
| Tracker to GitHub | New comments | Only with `syncComments: true` | Posted as the GitHub person who linked the comment's author, ending with `From <key> in <tracker>`. Skipped when the author has not linked, for drafts, and on a PUBLIC repository unless `allowPublic`. Jira needs the `comment_created` webhook event; Linear needs `Comment` in the webhook's resource types. |
| Tracker to GitHub | Comment edits and deletions, labels, assignees, priorities, due dates | No | |
| Tracker to GitHub | Title or description edits after creation | No | |
| Tracker to GitHub | Deletions | No | |
| GitHub to tracker | Board Status of a linked item | Yes, always | Moves the tracker's status category. No comment. Needs a configured route and a linked creator. |
| GitHub to tracker | Issue closed | Yes | Moves to done, and adds `GitHub issue #<n> was closed: <url>`. |
| GitHub to tracker | Issue reopened from done | Yes | Moves off done, and adds `GitHub issue #<n> was reopened: <url>`. |
| GitHub to tracker | Discussion answered or closed | Yes | Moves to done, and adds a comment that says it was answered or closed. |
| GitHub to tracker | Discussion reopened from done | Yes | Moves off done, and adds a reopened comment. |
| GitHub to tracker | Draft status | Status only | No comment, because drafts have no number or URL. |
| GitHub to tracker | Pull requests | No | No pull request event reaches the tracker sync, and creation never links a pull request. |
| GitHub to tracker | New issue and discussion comments | Only with `syncComments: true` | Read as the link's creator and added as `Comment on GitHub: <url>` plus the text. The App needs the `issue_comment` and `discussion_comment` events. |
| GitHub to tracker | Comment edits and deletions, labels, assignees, due dates, deletions | No | |
| Either | A ticket that matches no route | Ignored | No comment and no write. |

Two things to note. The status flow from GitHub to the tracker needs no `syncStatus`. The flow from the tracker to
GitHub does. And when `syncStatus` is set, the ticket's current state wins over the route's `initialStatus`.

## 9. Status categories

Every status is mapped to one of three categories: `todo`, `in_progress` or `done`. The mapping is by name for a GitHub
board, and by the tracker's own category for Jira and Linear. The code is in `packages/tracker/src/status.ts`.

| Source | Value | Category |
| --- | --- | --- |
| GitHub Status option name (ignoring case; whole words) | contains `done`, `complete`, `completed`, `closed`, `shipped`, `released`, `merged`, `cancelled` or `canceled` | done |
| | contains `in progress`, `progress`, `doing`, `active`, `started`, `review`, `testing` or `wip` | in progress |
| | anything else, including an empty name | to do |
| Jira status category | `new` | to do |
| | `indeterminate` | in progress |
| | `done` | done |
| | any other key | to do |
| Linear state type | `started` | in progress |
| | `completed` or `canceled` | done |
| | `triage`, `backlog`, `unstarted` and any other type | to do |

A GitHub option name is checked for done first. So `In review, done` is done, and `Code review` is in progress.

## 10. The fixed comments

open.project writes only fixed text to a tracker. The texts below are copied from `packages/tracker/src/create.ts`,
`link.ts` and `sink.ts`. Each one is posted as a comment on the ticket. The variable parts are the GitHub number, the
URL and the link code.

**Refusals on creation** (`packages/tracker/src/create.ts`). Each refusal is posted, and nothing is created.

| Comment | What it means |
| --- | --- |
| Not created on GitHub: the linked GitHub account cannot create work in that place. | The creator cannot read or write the repository or board, or the route has no repository. |
| Not created on GitHub: the target is public, and this route does not allow public targets. | The repository or board is PUBLIC and the route has no `allowPublic`. |
| Not created on GitHub: that repository does not accept work from trackers. | `REPO_GATES` sets `denyAutomation` for the repository. Draft routes are not affected. |
| Not created on GitHub: issues are turned off for that repository. | The repository has issues turned off. |
| Not created on GitHub: discussions are turned off for that repository. | The repository has discussions turned off. |
| Not created on GitHub: that discussion category does not exist. | The route's `discussionCategory` is not a category of the repository. |
| Your GitHub sign-in has expired. Sign in to open.project with GitHub, then create the ticket again. | The creator's GitHub sign-in no longer works. |

**Successful creation** (`create.ts`):

| Comment | What it means |
| --- | --- |
| Created on GitHub: \<url\> | An issue or discussion was created. Its URL follows. |
| Created as a draft on the GitHub project #\<number\>. | A draft was added to the board. Drafts have no URL. |

**Linking** (`packages/tracker/src/link.ts` and `create.ts`). The texts below are shown as they are sent. The only
variable parts are `<public URL>`, `<code>` and the tracker's name.

A Jira ticket from a creator who is not linked yet gets this comment. For Linear, the same text with Linear in place of
Jira. The ticket is kept for seven days:

> To create this ticket on GitHub as you, connect your Jira account to open.project.
>
> Open this link, sign in to GitHub, then to Jira as the same person: `<public URL>/auth/github/login?tstart=jira`
>
> Only follow it if you created this ticket.

A bridge ticket from a creator who is not linked yet gets this comment. The code in it is visible to every reader of the
ticket, and the ticket is not kept:

> To create this ticket on GitHub as you, connect your GitHub account to open.project.
>
> Open this link, sign in with GitHub, and confirm: `<public URL>/auth/github/login?tlink=<code>`
>
> The link works for 15 minutes. Follow it only if you created this ticket. Once you are linked, send this ticket again from
> the tool so it can be created on GitHub.

When Jira linking is not set up (section 3c), a creator is told the following, and the ticket is not kept. For Linear, the
same text with Linear in place of Jira:

> Not created on GitHub: linking Jira accounts is not set up on this server. Ask the open.project administrator to set it up,
> then create the ticket again.

**Outbound comments** (`packages/tracker/src/sink.ts`). Sent when a GitHub change closes, answers or reopens a linked item:

| Comment | What it means |
| --- | --- |
| GitHub issue #\<n\> was closed: \<url\> | The issue closed. |
| GitHub discussion #\<n\> was answered: \<url\> | The discussion was answered. |
| GitHub discussion #\<n\> was closed: \<url\> | The discussion was closed. |
| GitHub issue #\<n\> was reopened: \<url\> | The issue was reopened from done. A discussion gets the same text with "discussion". |

Some texts are not comments. A retry that waits for a reservation throws `creation of this ticket is in progress; it will be
retried`. It is logged, and the outbox runs it again. Nothing is posted. The code also has a "was merged" text for
pull requests. No pull request is linked, so it is never sent.

## 11. Security and privacy

- **Secrets.** `JIRA_API_TOKEN`, `JIRA_WEBHOOK_SECRET`, `LINEAR_API_KEY`, `LINEAR_WEBHOOK_SECRET`, `BRIDGE_SECRET`,
  `ATLASSIAN_CLIENT_SECRET` and `LINEAR_CLIENT_SECRET` are read from the environment. They are not put in URLs. Errors
  name an operation and a status, never a secret, a reply body or a ticket field. The Linear key travels in the
  `Authorization` header, and the Jira credentials use basic authentication in the header.
- **Link codes and sign-in links.** A bridge link code is in the comment's URL, and the server stores only its SHA-256.
  The login route's query string is dropped from logs, and link codes are never logged.
- **The OAuth token** is used once to ask the tracker who it belongs to, and is never stored, logged or returned. The
  proof of the account is held in a signed cookie in the browser that signed in, for ten minutes, bound to that GitHub
  session.
- **What each tracker can read and write.**
  - Jira: reads the ticket's summary, description, project, issue type, status, labels and creator. Writes transitions,
    comments and remote links. Reads `/myself`. The sign-in asks only for `read:me`.
  - Linear: reads the issue's identifier, title, description, URL, labels, creator, state and team. Writes state
    changes, comments and attachments. The sign-in asks only for `read`, and the server reads the viewer's id and name.
  - The bridge: reads nothing. Its ticket arrives in the inbound request, and is not stored. Outbound messages carry
    ids, categories, numbers, URLs and fixed comment text, including the link code when a link is pending.
- **The `potomac-hq` note.** A tracker write to a repository is refused only when its `REPO_GATES` entry sets
  `denyAutomation` to true. Unlike the workflow code, the tracker has no built-in refusal for the repository named
  `potomac-hq`. The `REPO_GATES` entry for it in docs/operations.md sets `denyAutomation` to true, so keep that entry
  set before any route points at `potomac-hq`. Discussions are off on that repository (docs/operations.md), so a
  discussion route there is refused anyway. The repository is public, so a route there needs `allowPublic`.
- **Logs.** Skip reasons are logged with the provider and a short reason. They do not contain ticket content.

## 12. Troubleshooting

- **A `401` on a webhook (`{"error":"bad signature"}`).**
  - Jira: the `X-Hub-Signature` or `X-Hub-Signature-256` value must be `sha256=` and the HMAC of the raw body with
    `JIRA_WEBHOOK_SECRET`. If a signature header is sent, the token header is not checked. Check which one your
    sender uses.
  - Linear: check `LINEAR_WEBHOOK_SECRET`, and check the server's clock. A `webhookTimestamp` more than five minutes
    away also gives `401`.
  - Bridge: sign the exact body bytes, and send the header as `X-Open-Project-Signature: sha256=<hex>`.
- **A `404` with `{"error":"tracker not configured"}`.** The provider's variables are missing or incomplete. Jira needs
  all four `JIRA_*` variables that section 3 names, Linear needs both `LINEAR_*` webhook and API variables, and the
  bridge needs both `BRIDGE_*` variables.
- **A dead job in the outbox.** A job that failed `OUTBOX_MAX_ATTEMPTS` times is `dead`. Look in the `outbox_jobs` table,
  with `status = 'dead'` and a `sink` that starts with `tracker`. `last_error` holds `HTTP <status>`, or an error class
  name such as `TrackerError`. It never holds a message. The outbox's backoff and the retention are in
  docs/operations.md, under "Outbox and retries" and "Tracker jobs". If a provider's variables were removed while its
  jobs were queued, those jobs die with `TrackerError`.
- **A refused link.** Read the result table in section 7. `409` means another GitHub account holds the tracker account.
  `410` or `404` means the link expired or was already used, so create the ticket again. A bridge creator who waited more
  than 15 minutes must send the ticket again from the tool, which posts a new link.
- **A ticket did not become an item.** The logs say why (`tracker create skipped`, with a `reason`):
  - `no route`: no route matches the ticket's project, label or issue type.
  - `not the creator`: only the creator's own creation event counts.
  - `creator not linked` or `linking not set up`: see section 3c, or section 7.
  - `sign-in expired`: the creator must sign in to GitHub again.
  - `refused`: a comment on the ticket says why (section 10).
- **A status that does not follow.** Check these in order. The logs say which one applied (`tracker status skipped` or
  `tracker link skipped`, with a `reason`).
  1. The route key: the route must still be in `TRACKER_ROUTES` with the same provider, project, kind, repository and
     board (`route no longer configured`).
  2. The creator's account: the creator must still be linked (`creator no longer linked`, or `actor not linked` for a
     tracker change).
  3. `denyAutomation` in `REPO_GATES` for the repository (`automation denied`).
  4. A PUBLIC repository or board without `allowPublic` (`public repository not allowed`, `public board not allowed`).
  5. `syncStatus`, for a change that comes from the tracker (`sync off`).
  6. The creator can read the item (`creator cannot read the item`), and the item is on the route's board (`item is on
     another board`).
  7. The board has a Status field with an option for the category (`no status field`, `no option for category`).
  8. A discussion has no board, so `syncStatus` cannot apply (`no board`).
  9. A status change that arrives while the ticket is still being created waits and is retried until the item's id is
     stored. If that never happens, the job ends dead (see "A dead job in the outbox").

## 13. Live verification

Each item below is not yet verified. The operator should run them in a sandbox organisation and a sandbox Jira project
(and a Linear team), and record the result. The same list is in ADR 0012 and in docs/design/roadmap-completion.md
(section 11.2, LV15 to LV20).

- Jira: the webhook headers (`X-Hub-Signature` and `X-Hub-Signature-256`, and the Automation header
  `X-Open-Project-Token`), and the body Jira sends for a created issue and for an updated status.
- Jira: the transitions call with `expand=transitions.fields`, the remote link and comment responses, and `/myself`.
- Jira: the Atlassian OAuth token exchange and `/me`.
- Linear: the webhook fields (`action`, `type`, `data.id`, `updatedFrom.stateId`, `actor.id`, `webhookTimestamp`).
- Linear: its answer for an issue that does not exist, and the OAuth viewer query.
- The bridge, with a real Zapier or Make scenario in both directions, including the `503` retry path and the outbound
  signature check.
- The end-to-end test: creation, status both ways, the closing comment, the link and unlink flows, and the `409` path.
