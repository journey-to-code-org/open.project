# open.project: design for roadmap completion and the potomac-hq hookup

Date: 2026-11-29. Repo: open.project (branch main, commit 479dde6 plus the uncommitted working tree in the codebase map). Revision 2: changes from the three critiques are listed in section 12, and each applied fix is marked "(R)" where it lands.

Evidence: the codebase map (cited "map gap N"), ADRs 0001-0004, README roadmap, potomac-hq docs (workflow.md, conventions.md, tool-boundaries.md, decisions 0007 and 0021, ci.yml, tools/release/changelog.mjs and check.mjs), the vendored GitHub schema (packages/core/schema/github.graphql), and external checks made 2026-11-29 (GitHub webhook event catalog, GitHub App REST permission table, Discord component and interaction reference).

Verification labels: VERIFIED means checked against one of those sources on 2026-11-29. VERIFY means the implementer must confirm before relying on it. Nothing marked VERIFY is claimed as tested.

## 1. Goals and non-goals

### 1.1 Goals

- G1. Every roadmap item in README.md (1 Projects, 2 Discussions, 3 Pull requests, 4 Discord, 5 More) and every engineering follow-up has a work package (section 3), tests, and a live-verify list (section 11).
- G2. open.project works on Potomac-Solutions/potomac-hq for its ship-by-pull-request flow: PR queue for staging, CI status, reviews, human-confirmed merges, changelog PRs, a release view (staging ahead and behind main), release PRs with a typed version confirmation, and deploy status per environment.
- G3. Every write acts as the signed-in person with their user token (ADR 0003). Sinks never write (ADR 0004).
- G4. GitHub stays the source of truth (ADR 0001). The database holds only: identities, sessions and link codes (hashed), Discord and chat channel mappings, the webhook ledger, the outbox, sync watermarks, discussion-to-issue links, automation rules and their run log, Discord schedules, and installation lifecycle state.

### 1.2 Non-goals

- N1. No copy of GitHub project, issue, PR or discussion data, and no history. Analytics read current state only (D6). No burndown.
- N2. No linking of HQ's internal tasks to GitHub. conventions.md:65 says an undecided bridge is asked, not guessed. HQ tasks stay in HQ (D1).
- N3. ~~No Slack or Teams inbound commands.~~ Reversed in 2026-12: chat commands act as a person linked by a one-time code (D18, ADR 0013).
- N4. No bearer or API-key auth. No caller needs it yet (D25).
- N5. No multi-replica live feed (D11).
- N6. No project deletion, no org-level issue fields, no Actions data, no Administration permission.
- N7. No merge, release or deploy started by automation, or without a human confirmation in the UI.
- N8. No write to potomac-hq from tests, fixtures, CI or background jobs. Tests use fakes and the schema snapshot only.

## 2. Architecture changes

2.1 Transactional outbox replaces inline sinks (map: job queue, ledger pruning gaps).
A webhook is normalized by a pure function. One database transaction inserts the webhook_deliveries row and one outbox_jobs row per sink that the subject filter selects (sinksFor). The route answers 202 with result "queued" before any sink runs. OutboxWorker claims jobs under a lease, calls sink.handle(event), and completes the job or retries. Backoff is min(3600 s, 5 s x 2^(attempt-1)) plus 0 to 1 s of jitter. A job is dead after 8 attempts. Job rows hold the delivery id, sink, kind, subject, action, installation id, owner login and node ids. They never hold titles, bodies, URLs, actor logins or repository names (rule 4, R). A sink re-reads anything it shows through GitHub, as the linked person (D9), and never writes. GitHub redeliveries reuse X-GitHub-Delivery, so the delivery id is the dedupe key. Automation is not a sink: a job with sink "workflow" is written in the same transaction and consumed by the workflow task (section 2.11, D34, R). MemoryStore implements the same semantics for development and tests.

2.2 One gateway factory per identity (map: REST not exposed; installation gateways unguarded).
packages/core exports createActingGateways({gql, rest}) for interface actions (acting user) and createReadGateways(gql) for background work. The read factory wraps GraphQL in guardReadOnly, which rejects any mutation document, so installation identities are read-only by construction. Only apps/server/src/github.ts imports Octokit. Discord and chat code receive gateways from factories.

2.3 Live feed scoping (ADR 0004 section 3, amended; map: owner-wide feed leak).
- Project subscribers get project-item invalidations as {kind, projectNodeId} with no nodeId. A subscriber gets one only when the content node is readable as that subscriber (IssueGateway.getByNodeId or PullGateway.getByNodeId returns non-null; drafts pass). The check is cached 5 minutes per (user, content) (R, critic 2 item 2). Issue and PR events are not forwarded to project subscribers; boards poll instead (D32, R).
- Repo subscribers get {kind, repositoryNodeId, nodeId} only for repositories they can read. GitHub's node query returns viewerPermission for the user, and null means no access. The answer is cached for 5 minutes per (user, repository).
- Streams close on logout, when a re-check fails, and when the project owner check fails.

2.4 Reconciliation without snapshots (map: periodic reconciliation gap).
Every 6 hours (RECONCILE_INTERVAL_HOURS) the reconcile task does three things (D33, R, critic 3 item 4). (1) It sends a reconcile invalidation to each open project subscription; the open board re-reads from GitHub, which corrects missed deletions and changes. (2) It lists failed GitHub deliveries through the App's delivery API (App JWT; endpoint names VERIFY) and redelivers those whose delivery id is not in the ledger. Deliveries that GitHub never recorded as failed are not recovered; docs/operations.md says so. (3) It re-checks each Discord and chat mapping. When the person who linked a mapping can no longer read its project, the mapping sets titles_disabled, stops sending titles, and the owner is told. Watermarks record the last reconcile time. Installation status is refreshed from the installations table.

2.5 Rate budgeting (map: rate-limit gap).
RequestBudget (core) keys budgets by principal and by resource: REST (x-ratelimit-resource core) and GraphQL (resource graphql, separate counters, R). The limit is read from x-ratelimit-limit, not a constant. Installation GraphQL points start at 5,000 an hour and rise with repositories (capped at 12,500 non-GHEC, 10,000 GHEC); a user-to-server token has 5,000 points an hour per user (critic 1 D4). Real GraphQL cost comes from rateLimit { cost remaining resetAt }. The budget keeps 20 percent in reserve. Secondary limits (R, critic 1 D5): GraphQL at most 2,000 points a minute per endpoint, and content-generating requests (GraphQL mutations included) at most 80 a minute and 500 an hour, so an hourly content budget of 500 applies beside the 60-per-minute per-user mutation limit. Read routes have a per-user limit of 120 requests a minute (critic 3 item 49). A secondary-limit response pauses that principal. Exhaustion returns 429 with Retry-After. Budgets live in process (D11).

2.6 Routes by domain (map: api.ts is one file).
apps/server/src/routes/api/ holds one module per domain. Each exports a Fastify plugin registered in index.ts. Shared JSON-schema fragments and error mapping are in shared.ts.

2.7 Web.
A hash router with a typed Route union (apps/web/src/router.ts). One api module per domain under apps/web/src/api/. Shared components: Dialog, ConfirmDialog, VisibilityWarning, LabelChip, AssigneePicker, LiveRegion. One CSS file per page area. Board.tsx moves under pages/project/.

2.8 Packages.
packages/discord splits into a framework-free interaction router (interactions.ts), a custom-id codec, a draft store, and discord.js code confined to bot.ts. New packages/chat holds outbound Slack and Teams notifiers, Slack signature verification, and channel mapping. New packages/automation holds the rule model, engine and runner.

2.9 Worker.
apps/server/src/worker.ts runs registered tasks on one scheduler: outbox (continuous), workflow (continuous), discord-schedules (every 30 s, registered by WP-DISCORD), reconcile (every 6 h, which calls each registered mapping checker), prune (every hour). Each package exports a register function that main.ts calls (section 10.5, R, critic 3 items 12-13). On SIGTERM it stops claiming, waits up to 10 s for in-flight jobs, then the server closes.

2.10 Secrets and logs (map: log redaction; raw session ids).
Sessions and link codes are stored as SHA-256 of the random id. The raw value exists only in the cookie or the link URL. Request logs drop query strings for /auth/github/callback and /auth/github/login, and never log cookie or authorization headers. Chat webhook URLs are sealed with TokenCipher. Sealed values carry a version prefix, and TOKEN_ENCRYPTION_KEY_PREVIOUS is tried on open, so the key can rotate. Error text stored in job rows or logs is sanitised, and a sealed webhook URL never reaches last_error (R, critic 2 item 16).

2.11 Workflows: automation is not a sink (R; critic 2 item 3, critic 3 item 1; ADR 0011 amends ADR 0004). The webhook processor writes a job with sink "workflow" in the same transaction as the outbox rows, for each enabled rule whose trigger matches. The workflow task claims those jobs and is not an EventSink and is absent from sinksFor. It runs the rule as the rule's creator through that person's token. Sinks still never write. The loop guard is the trigger scope (no trigger is a project_item event) plus the per-node repeat guard in section 3.11. A rule on a repository listed in REPO_GATES is refused before any write unless its gate config allows automation (section 5.4).

## 3. Work packages

Ownership rules:
- Each package has one implementer. A package may create or edit only the files it lists in section 3. A change to another package's file goes to that package's owner.
- Wave 0 (section 10) creates every shared seam: types, stubs, route and page skeletons. After Wave 0, no package edits a shared seam except its own.
- Each package runs `npm run typecheck`, `npm test` and `npm run build` before it merges.
- Live-verify items are listed, never claimed as tested.

### 3.1 WP-CORE: domain gateways (owner: core implementer)

Depends on: Wave 0a only. CORE-1 merges first; the other parts follow it (R, critic 3 items 12 and 17).

Files (may create or edit):
- packages/core/src/index.ts (re-exports every module below)
- packages/core/src/types.ts, rest.ts, graphql.ts, gateways.ts, budget.ts, testing.ts
- packages/core/src/gateway.ts (ProjectGateway) and queries.ts (Projects V2 documents)
- packages/core/src/repos.ts, repos-queries.ts
- packages/core/src/issues.ts, issues-queries.ts
- packages/core/src/pulls.ts, pulls-queries.ts, gates.ts, changelog.ts, releases.ts
- packages/core/src/discussions.ts, discussions-queries.ts
- packages/core/src/planning.ts, access.ts, access-queries.ts
- packages/core/src/documents.ts (barrel that re-exports every *-queries.ts and queries.ts)
- packages/core/src/*.test.ts for each module above

Deliverables:
- Split: CORE-1 (types, graphql, budget, gateways, testing, ProjectGateway, documents.ts, index.ts; merges first), CORE-2 (repos, issues), CORE-3 (pulls, gates, changelog, releases, access), CORE-4 (discussions, planning). access.ts and budget.ts are Wave 0a stubs (R, critic 3 item 12).
- ProjectGateway (signatures in section 4.1): paged project and field lists (item assignees and fieldValues use pageAll, and setAssignees refuses a truncated list; R, critic 3 item 28); archivedStates on getProject; updateProject (title, shortDescription, readme, closed); updateDraft (title, body); setAssignees with an expected-list check that raises AssigneeConflictError; assignToMe built on setAssignees; clearFieldValue; multi-select values (ProjectV2FieldValue.multiSelectOptionIds, VERIFIED in the schema); setArchived; deleteItem; addItem (addProjectV2ItemById by content node id); moveItem (updateProjectV2ItemPosition); createField for TEXT, NUMBER, DATE, SINGLE_SELECT, MULTI_SELECT (multiSelectOptions, schema:5992; R, critic 1 A3) and ITERATION (the gateway builds the iterations and sends ProjectV2IterationFieldConfigurationInput {startDate, duration, iterations}, schema:26430-26439; R, critic 1 A1); single-select option descriptions are sent as "" when absent (schema:26749-26750; R, critic 1 A2); renameField; deleteField (built-in field types are refused; R, critic 3 item 16). Draft assignees are set as the full list through updateProjectV2DraftIssue (assigneeIds, schema:43985), because drafts have no add or remove mutation (R, critic 1 D11). promoteDraft resolves the repository node id first, because convertProjectV2DraftIssueItemToIssue takes repositoryId (schema:4906-4915 and 17907; R, critic 1 A4). A user-owned project returns 422 (D42). deleteProjectV2 is not exposed (D20).
- RepoGateway: repository facts including visibility (VERIFIED: PUBLIC, PRIVATE, INTERNAL) and viewerPermission; labels create, update and delete (repository-scoped, D16); milestones read through GraphQL and written through REST (no GraphQL milestone mutation exists, VERIFIED); org members (membersWithRole has no query argument, schema:22072-22086, so suggestions filter client-side over up to 3 pages; repository suggestions use assignableUsers(query:), schema:33248; R, critic 1 A7); readFile for CHANGELOG.md and package.json at a ref; refOid; compare (Ref.compare, VERIFIED); branchChecks (check runs and statuses at a ref's head); deployments (Repository.deployments(environments:); a Deployment has latestStatus { state environmentUrl } and no state field, schema:7780, 8168, 8159; R, critic 1 A10); hasIssuesEnabled (schema:33599; R, critic 1 D13).
- IssueGateway: list with IssueFilters (states, labels as a list, milestoneNumber as a String, assignee; schema:14782-14795; R, critic 1 A8); detail with sub-issues and project items; create; update (state, title, body, labels replaced as a set, milestone or null); setAssignees; comments; sub-issue add and remove; getByNodeId.
- PullGateway: list; detail (reviewDecision, latestReviews, reviewRequests, reviewThreads, statusCheckRollup, mergeable, mergeStateStatus, files, viewerLatestReview, projectItems, all VERIFIED to exist); files with patch through REST, capped at 3,000 files at 100 per page, because PullRequestChangedFile has no patch field (VERIFIED; R, critic 1 D8); create; createChangelogPr (createRef with the refs/heads/ prefix, schema:6161-6164, R, critic 1 A5; then readFile, then createCommitOnBranch with expectedHeadOid, then createPullRequest); submitReview (APPROVE, REQUEST_CHANGES, COMMENT; submits the viewer's pending review when one exists); addThread; replyToThread; setThreadResolved; requestReviewers; setDraft; updateBranch; setState; merge (mergePullRequest with expectedHeadOid); findOpen; getByNodeId; itemsFor.
- gates.ts: evaluateGates and parseRepoGates (sections 4.1 and 5.4). Gate inputs now include isCrossRepository and headRepository (schema:27647, 27625), mergeStateStatus, the allowed merge methods (schema:33847, 34185, 34367), viewerDidAuthor, mainMergers and denyWrites (R, critic 1 A14 and D1; critic 2 items 5 to 7).
- changelog.ts: unreleasedEntries, sectionHasEntries, insertUnreleasedLine, versionOf. The format matches potomac-hq (VERIFIED from tools/release/changelog.mjs and CHANGELOG.md): a "## [Unreleased]" heading, "- " bullets, and "## [x.y.z] - date" version headings.
- releases.ts: releaseStatus and openReleasePr.
- discussions.ts: enabled, categories, list, get, create, comment, vote, markAnswer, setState. answered is Discussion.isAnswered (schema:8395), commentCount is comments.totalCount, and hasPoll is poll != null (schema:8427). The critic's "no answered field" claim is rejected in part, since isAnswered exists (R, critic 1 A9). Conversion has no single mutation (R, critic 1 D12).
- planning.ts: iterationBuckets, cycleStats, throughputByWeek, wipByStatus. Pure functions only.
- access.ts: repositoryPermission and canReadRepository, through the node query for viewerPermission.
- budget.ts: RequestBudget (section 4.1).
- graphql.ts: guardReadOnly, pageAll, and mapping of GraphQL errors to typed errors.

GraphQL documents added (each must validate in schema.test.ts). Names are the export names.
- queries.ts: UPDATE_PROJECT, UPDATE_DRAFT, CLEAR_FIELD_VALUE, ARCHIVE_ITEM, UNARCHIVE_ITEM, DELETE_ITEM, ADD_ITEM_BY_ID, MOVE_ITEM, CREATE_FIELD, RENAME_FIELD, DELETE_FIELD, SET_ASSIGNEES_CONTENT, FIND_PROJECT_DETAIL. Existing documents are extended: GET_PROJECT (archivedStates, paged fields), FIELD_CONFIG (queries.ts:14; startDate, duration and completedIterations; R, critic 3 item 29), SET_FIELD_VALUE (multi-select), LIST_PROJECTS (paged), item assignees and fieldValues (paged; queries.ts:56 and 117-149 use first 50 and first 20; R, critic 3 item 28), and the ITEM fragment (labels, milestone, createdAt and updatedAt on the item, closedAt and mergedAt on content).
- repos-queries.ts: REPO_INFO, LIST_REPOS, LIST_LABELS, CREATE_LABEL, UPDATE_LABEL, DELETE_LABEL, LIST_MILESTONES, ORG_MEMBERS, READ_FILE, REF_OID, COMPARE_REFS, BRANCH_CHECKS, LIST_DEPLOYMENTS.
- issues-queries.ts: LIST_ISSUES, GET_ISSUE, CREATE_ISSUE, UPDATE_ISSUE, LIST_COMMENTS, ADD_COMMENT, ADD_SUB_ISSUE, REMOVE_SUB_ISSUE, REPLACE_ACTORS, GET_ISSUE_BY_ID, ISSUE_PROJECT_ITEMS.
- pulls-queries.ts: LIST_PULLS, GET_PULL, GET_PULL_BY_ID, CREATE_PULL, CREATE_REF, CREATE_COMMIT_ON_BRANCH, ADD_REVIEW, SUBMIT_REVIEW, ADD_THREAD, REPLY_THREAD, RESOLVE_THREAD, UNRESOLVE_THREAD, REQUEST_REVIEWS, MARK_READY, CONVERT_TO_DRAFT, UPDATE_BRANCH, CLOSE_PULL, REOPEN_PULL, MERGE_PULL, PULL_PROJECT_ITEMS.
- discussions-queries.ts: DISCUSSIONS_ENABLED, DISCUSSION_CATEGORIES, LIST_DISCUSSIONS, GET_DISCUSSION, CREATE_DISCUSSION, ADD_DISCUSSION_COMMENT, ADD_POLL_VOTE, MARK_ANSWER, CLOSE_DISCUSSION, REOPEN_DISCUSSION.
- access-queries.ts: REPO_VIEWER_PERMISSION.
About 60 documents in total. schema.test.ts requires more than 10.

Tests:
- Each new gateway method has at least two cases in its test file: the variables sent, the mapping of the response, and one error path (a null node raises NotFoundError; a GraphQL error raises the mapped error).
- gates.test.ts: a table with each gate id, pass and fail, using a potomac-hq fixture config (requiredChecks as listed in section 5.4).
- changelog.test.ts: a small fixture in the potomac-hq layout. Covers inserting at the end of Unreleased, a missing heading (throws), and versionOf.
- releases.test.ts: fake reads. Ahead and behind counts, open release PR detection, and unreleased entries.
- graphql.test.ts: guardReadOnly rejects a mutation and passes a query; error mapping.
- budget.test.ts: take, observe, pause, and the reserve.
- planning.test.ts: buckets include an unscheduled bucket; cycle stats on a fixed sample.
- schema.test.ts: all documents validate; the count is at least 60.

Manual checks: none.

Live-verify later (never claimed as tested):
- Each mutation runs against a real GitHub test repository and board owned by the owner, not potomac-hq.
- Iteration field creation on a throwaway board, and the single-select colour enum values (VERIFY).
- Repository.deployments field name and shape (VERIFY).
- A permission error on a repository where the person has read access only maps to 403.

### 3.2 WP-PLATFORM: store, outbox, sync, server security (owner: platform implementer)

Depends on: Wave 0a, and CORE-1 (access.ts, budget.ts) before PLAT-SERVER merges. Split: PLAT-STORE (migrations 002-008, memory and postgres methods, contract.ts, crypto, prune), PLAT-SYNC (normalize, events, processor, outbox-worker, fixtures, doc-events), PLAT-SERVER (live-feed scoping, auth and logging, session hashing, shared.ts, github.ts, ratelimit, config, events and me routes, SIGTERM), PLAT-OPS (ci.yml, reconcile wiring, main.ts after Wave 2) (R, critic 3 items 12 and 17).

Files (may create or edit):
- packages/sync/src/events.ts, normalize.ts, processor.ts, outbox-worker.ts, index.ts, signature.ts (unchanged), fixtures/*.json
- packages/sync/src/*.test.ts (normalize.test.ts, processor.test.ts, outbox-worker.test.ts, doc-events.test.ts; sync.test.ts updated)
- packages/store/src/types.ts, memory.ts, postgres.ts, crypto.ts, contract.ts, index.ts
- packages/store/src/store.test.ts and postgres.test.ts (postgres skipped unless TEST_DATABASE_URL is set)
- packages/store/migrations/002_outbox.sql through 008_installations.sql (section 6)
- apps/server/src/main.ts, app.ts, config.ts, github.ts, tokens.ts, ports.ts (final in Wave 0), live-feed.ts, worker.ts, ratelimit.ts, logging.ts
- apps/server/src/routes/auth.ts, routes/webhooks.ts
- apps/server/src/routes/api/index.ts, shared.ts, me.ts, events.ts
- apps/server/src/routes/api/projects.ts is moved in Wave 0 and then owned by WP-WEB-PROJECTS
- apps/server/src/*.test.ts and apps/server/src/routes/*.test.ts for the files above
- .github/workflows/ci.yml (adds a Postgres 16 service and sets TEST_DATABASE_URL for the store tests)

Deliverables:
- Outbox and worker (sections 2.1 and 4.2). processor.ts no longer calls sinks inline. markDelivery is removed.
- normalize.ts covers every subject in section 7.2, including the new event names. It emits JobEvent, not DomainEvent. Titles and URLs are not carried to sinks.
- sinksFor(event) selects sinks: live-feed for every subject; discord for project_item, pull_request, check_run and check_suite; chat for project_item. Discord and chat jobs are per channel (sink names discord:<channelId> and chat:<id>), created from the mappings at enqueue time, so a retry resends only the failing channel (R, critic 3 item 21). Workflow jobs (sink "workflow") are written for pull_request and issue events that match an enabled rule (section 2.11; R, critic 2 item 3).
- Installation lifecycle: installation and installation_repositories events update the installations table. A deleted or suspended installation clears installation_id on its mappings and disables automation rules for that owner, with a reason. This closes the map gap on stale installation ids.
- Live feed scoping (section 2.3). LiveFeed takes subscribers by scope; closeUser(githubId) runs on logout. The owner-wide feed is removed. The test at app.test.ts:169-181 asserted the old leak and is rewritten.
- Redaction (section 2.10): Fastify logger serializers and redact paths. Test: a captured log line for /auth/github/callback?code=... contains no code.
- Sessions and link codes hashed. Migration 003 deletes existing rows, so users sign in once more.
- Token sealing with a version prefix and TOKEN_ENCRYPTION_KEY_PREVIOUS (map gap: key rotation).
- PostgresStore: pool.on("error") logs the error (map risk: no error listener).
- Error mapping in shared.ts (section 5.5). The regex that matched "title" in messages is removed. GitHub RequestError status is mapped (map risk: REST errors become 500).
- promote and assign-me check that the item belongs to the project in the path (map risk: path ignored).
- Per-user mutation limiter (ratelimit.ts) and budget wiring in github.ts (section 2.5).
- Worker tasks (section 2.9), including reconcile and prune (section 6.3).
- SIGTERM drain order (section 2.9). SSE streams are closed explicitly before app.close(), which addresses the map's forceCloseConnections risk.
- ci.yml: a Postgres 16 service container for the store's postgres.test.ts.
- assertItemInProject(projectNodeId, itemId) in shared.ts, final in Wave 0a, called by projects.ts for promote, assign-me, archive, unarchive and delete (R, critic 3 item 9; critic 2 item 14).
- Startup: DATABASE_URL is required when NODE_ENV is production (R, critic 3 item 69). A missing apps/web/dist logs a warning at boot (R, critic 3 item 68).
- Webhook payload keys used by normalize.ts follow section 7.2 (sha for status, after for push, head_sha for check runs and suites). Deliveries are never redelivered by this package; the reconcile task does that (section 2.4, D33).

Tests:
- normalize.test.ts: one fixture per subject and action in section 7.2. Fixtures are marked SYNTHETIC unless recorded from a GitHub redelivery. Fixtures for VERIFY subjects are shape tests, not evidence (R, critic 3 item 71). Each fixture checks the JobEvent fields and that no title or URL is produced.
- processor.test.ts: a duplicate delivery returns "duplicate" and enqueues nothing new; sinksFor selection; a non-handled event returns "ignored".
- outbox-worker.test.ts: success completes the job; failure schedules a retry with the backoff table (exact values); the 8th failure marks the job dead; an expired lease is reclaimed; one failing sink does not block another.
- doc-events.test.ts: the events block between <!-- events:start --> and <!-- events:end --> in docs/github-app-setup.md equals HANDLED_EVENTS. PLAT-SYNC owns that block, so the test is not red before WP-DOCS finishes (R, critic 3 item 14).
- contract.ts runs against MemoryStore always and against PostgresStore when TEST_DATABASE_URL is set. It covers enqueue atomicity (a duplicate leaves no job rows), claimJobs leases, prune, hashed sessions and link codes, and channel repo and schedule rows.
- live-feed.test.ts: a repo event is not sent to a user whose viewerPermission is null; a project item event has no nodeId; closeUser closes streams; a failed re-check closes the stream.
- app.test.ts updated: /webhooks/github returns 202 with result "queued"; the auth callback log contains no code.
- tokens.test.ts and a crypto test: a legacy sealed value opens; a versioned value opens with the previous key after rotation.
- ratelimit.test.ts; an error-mapping matrix test (every row of section 5.5).
- Also (R, critic 3 items 50 and 62): SSE 400 and 404 rules; logout closing streams; healthz; config parsing (REPO_GATES errors, TOKEN_ENCRYPTION_KEY_PREVIOUS); github.ts budget and error adapters; installationIdForOwner; migrate.ts; installation lifecycle (rules disabled with a reason); reconcile flags; worker drain with fake timers; the 5-minute viewerCanRead cache with a fake clock; project subscribers receiving no repository events; project item invalidations carrying no nodeId; prune of a delivery that is later redelivered.

Manual checks: none in this package.

Live-verify later:
- Migrations 002 to 008 apply on Railway Postgres, and the Postgres contract test passes in CI.
- A real webhook redelivery is processed once (VERIFY on a sandbox repository).
- SIGTERM drain on Railway, and SSE behaviour through the production proxy.
- Installation lifecycle events on a sandbox installation (VERIFY payload keys, section 7.2).

### 3.3 WP-WEB-SHELL: router, layout, shared components, api client (owner: shell implementer)

Depends on: Wave 0 (router types, page stubs, api index stubs).

Files (may create or edit):
- apps/web/src/main.tsx, index.html, router.ts, router.test.ts, App.tsx, live.ts, styles.css
- apps/web/src/api/client.ts, api/index.ts, api/me.ts, api/projects-core.ts (listProjects, addItem and createField, so WP-WEB-REPO and WP-WEB-PLANNING can use them in Wave 1; R, critic 3 item 11). apps/web/src/api.ts is deleted in Wave 0.
- apps/web/src/components/Dialog.tsx, ConfirmDialog.tsx, VisibilityWarning.tsx, LabelChip.tsx, AssigneePicker.tsx, LiveRegion.tsx, Layout.tsx, color.ts, color.test.ts
- apps/web/src/pages/Home.tsx and the page stubs created in Wave 0 (shell owns only the stubs; the domain packages replace the bodies of their own pages)
- apps/web/package.json (no new dependencies)

Deliverables:
- router.ts: the Route union and parseRoute and formatRoute (section 4.8). Hash forms are listed there. The legacy form #/owner/PVT_... redirects to the numbered project route.
- App.tsx: navigation (Projects, Repos, Pull requests, Discussions, Planning) and a skip link. One h1 per page. Focus moves to the h1 on route change. An error boundary shows a message and keeps navigation.
- Live status (map gap: green dot before install): the status reads "Live" only when the server reports installed and the stream is open. Otherwise it reads "Not installed" or "Offline". The warning moves from the picker to every project and repo page.
- live.ts: useLiveInvalidation (section 4.8). After a reconnect it calls onInvalidate with kind "reconnect" (map gap: no refetch after SSE reconnect).
- components: the props in section 4.8, with native dialog elements (showModal, so focus is trapped and Escape closes).
- color.ts: readableTextOn(hex) picks black or white text by WCAG contrast, and the dark-mode token for errors (map gap: dark-mode contrast).
- styles.css: colour tokens on :root with dark-mode overrides, focus-visible rules, link styling that is visible at rest, a 16 px gutter, no horizontal scroll at 360 px, and tap targets of at least 44 px.

- Sign-in and reauth: the ?error= value from the callback shows on the sign-in page, and a reauth response prompts sign-in again (map gap; ADR 0003; R, critic 3 item 41).
- Hero copy names only shipped features (R, critic 3 item 42).
- Rendered public text (issues, PR descriptions and reviews, discussion bodies and comments, changelog text) goes through a sanitiser: no raw HTML, javascript: and data: links blocked, links rel="noopener noreferrer", images only from an allowlist. The app ships a Content-Security-Policy: default-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none' (R, critic 2 item 9; rule 23).
- Tab mount points: RepoPage renders PullsTab, ReleaseTab and DiscussionsTab; ProjectPage renders Sprint and Analytics. The Wave 0 stubs exist so the domain packages fill them in (R, critic 3 item 10).

Tests:
- sanitiser.test.ts: hostile bodies (script tags, javascript: links, data: images, onerror attributes) render with no script and no raw HTML (R, critic 2 item 9).
- router.test.ts: every route round-trips through formatRoute and parseRoute; the legacy form maps to legacy-project; unknown paths map to not-found.
- color.test.ts: readableTextOn returns at least 4.5:1 for every label colour in the GitHub palette.
- api/client.ts: a fake fetch checks URL encoding, 204 handling, ApiError fields (status, message, reauth, gate), and the JSON content type on mutations.
- typecheck and vite build.

Manual checks:
- Keyboard-only pass through every dialog (open, tab order, Escape, focus return).
- 360 px width with no horizontal scroll.
- Dark mode contrast spot check.

Live-verify later: none beyond the manual checks.

### 3.4 WP-WEB-PROJECTS: board, project settings, automations, chat channels (owner: projects-web implementer)

Depends on: WP-CORE (ProjectGateway), WP-PLATFORM (routes/api/projects.ts, shared.ts), WP-WEB-SHELL (components and api client).

Split: PROJ-BOARD (board, cards, field editors, drafts, assignees, archive and delete, reorder, add to board), PROJ-VIEWS (table, filters, grouping, view-model), PROJ-ADMIN (settings, field administration, promote dialog, automations and chat panels, api/chat.ts, api/automation.ts) (R, critic 3 item 17).

Files (may create or edit):
- apps/web/src/pages/project/ProjectPage.tsx, Board.tsx (moved from apps/web/src/Board.tsx, which is deleted), Card.tsx, FieldEditors.tsx, DraftEditor.tsx, TableView.tsx, FilterBar.tsx, ProjectSettings.tsx, Automations.tsx, ChatChannels.tsx, PromoteDialog.tsx, view-model.ts, view-model.test.ts, project.css
- apps/web/src/api/projects.ts, api/chat.ts, api/automation.ts
- apps/server/src/routes/api/projects.ts, projects.test.ts (owned from Wave 0)

Deliverables:
- Board: status columns; move between statuses from the card menu and by keyboard; reorder inside a column (moveItem); card fields; assignee picker over org members (AssigneePicker); labels and milestone shown read-only on the card; archive, unarchive and delete (delete behind ConfirmDialog); draft title and body editing (updateDraft); add an existing issue or PR to the board by repository and number (addItem through the node id from the repo issue list); clear a field value; multi-select and iteration editors; a fix so that a card keeps focus after a status change (map gap: focus lost).
- Filters and grouping: text, assignee, label, status and any single-select field. Grouping by status or by one single-select field. The archive state is a server argument (archivedStates). Filters live in the URL.
- Table view: all items with sortable columns and the same filters.
- Project settings: rename, close and reopen (updateProject), and field administration (create, rename, delete a field; creation is shared with planning through api/projects.ts). Deleting a field requires ConfirmDialog.
- Automations panel: list rules, create from three templates (PR opened sets status; PR merged sets status; issue closed sets status), enable and disable, and show the runs list.
- Chat channels panel: add a Slack or Teams incoming webhook for this project (the URL is validated server-side), list channels, and remove one. A test message is not sent in this round.
- Promote dialog (PromoteDialog.tsx): a repository picker over paged listRepos. VisibilityWarning shows the draft title and body, which become public, and visibilityConfirm is sent for PUBLIC repositories (D37; R, critic 3 items 37 and 39).
- Built-in fields (ASSIGNEES, LABELS, MILESTONE, REPOSITORY, REVIEWERS, LINKED_PULL_REQUESTS, TITLE, TRACKS; schema:25727) are hidden from rename and delete (R, critic 3 item 16).
- Clearing: any field value can be cleared through the DELETE route, including single-select and iteration. This replaces the no-op "—" option (map gap).
- Drafts and focus: a failed draft save restores the title; switching projects remounts the board so no old data shows; focus returns to the card after a status change or a draft add (map web gaps; R, critic 3 item 40).
- Project visibility: when the project is public (VERIFY the ProjectV2 public field), draft creation and item edits show VisibilityWarning (D48; R, critic 3 item 60).
- Assign-me and assignee edits on drafts send the full list (D11).
- Legacy node-id URLs (#/owner/PVT_...) keep working through the redirect that the shell provides.

Tests:
- Built-in fields are not offered for rename or delete (view-model.test.ts; R, critic 3 item 16). Promote without visibilityConfirm on a PUBLIC repository returns 422 (projects.test.ts).
- view-model.test.ts: grouping by status and by a field; the filter parser; the field value builders (clear, multi-select, iteration, number, date); the assignee diff; the visibility rule that shows a warning before any public write.
- apps/server/src/routes/api/projects.test.ts: every project route in section 5.1 with its success status, 400 for schema failure, 404, 409 for an assignee conflict, and 422 when GitHub rejects the write. Uses the fake GitHub port.

Manual checks:
- Drag and keyboard reorder give the same result.
- Filters and grouping reflect the URL on reload.
- Delete and field deletion show the confirmation text and cancel cleanly.

Live-verify later:
- Every project write on a real org board, including archive, unarchive and delete, on a throwaway board. No writes to any board that matters.
- Org Projects V2 boards are not visible to the current gh token (map gap: read:project missing), so the check is done with the owner's app session.

### 3.5 WP-WEB-REPO: repository, issues, labels, milestones, sub-issues (owner: repo-web implementer)

Depends on: WP-CORE (RepoGateway, IssueGateway), WP-PLATFORM (route registration), WP-WEB-SHELL.

Files (may create or edit):
- apps/web/src/pages/repo/RepoPage.tsx, IssuesTab.tsx, IssuePage.tsx, LabelsTab.tsx, MilestonesTab.tsx, repo.css, view-model.ts, view-model.test.ts
- apps/web/src/api/repos.ts (repos, labels, milestones and issues)
- apps/server/src/routes/api/repos.ts, issues.ts, repos.test.ts, issues.test.ts

Deliverables:
- Repo overview: visibility badge; discussions enabled or disabled (no writes are offered when disabled); links to the tabs. The Issues tab and issue creation are offered only when hasIssuesEnabled is true (schema:33599; R, critic 1 D13).
- Issues list: state, label, milestone and assignee filters, and paging by cursor.
- Issue page: body, labels (set as a replaced list), milestone (or none), assignees (AssigneePicker), sub-issues with a completed count (add and remove), comments (list and add), close and reopen. Any public write shows VisibilityWarning first.
- Create issue: title, body, labels, milestone, assignees, and an optional parent issue. Shows VisibilityWarning first (public repository).
- Labels: create, rename and recolour, delete (ConfirmDialog). Colour input accepts six hex digits. Create and edit of a label or milestone on a public repository shows VisibilityWarning first (rule 6; R, critic 3 item 59).
- Milestones: create, edit (title, description, due date, open or closed), delete (ConfirmDialog). Due dates are entered as YYYY-MM-DD and sent as midnight UTC (YYYY-MM-DDT00:00:00Z). Clearing a due date is VERIFY (R, critic 1 D10).
- Add to board: lists the owner's projects and calls addItem.

Tests:
- view-model.test.ts: filter-to-query mapping; the public-visibility decision.
- repos.test.ts and issues.test.ts: each route in section 5.2 and 5.3 with success, 400 for bad colour, date or node id, 404, 409 for an assignee conflict, and 422 from GitHub. Milestone routes use the fake REST function and assert the REST route and parameters.

Manual checks: issue flows, label colours in light and dark mode, milestone due-date entry.

Live-verify later: labels and milestones are written only on a throwaway repository in the owner's organisation. potomac-hq is not written to.
### 3.6 WP-WEB-PULLS: PR queue, review workspace, merge, release (owner: pulls-web implementer)

Depends on: WP-CORE (PullGateway, gates.ts, releases.ts, changelog.ts), WP-PLATFORM (routes registration), WP-WEB-SHELL. Split: PULLS-QUEUE (list, detail, checks), PULLS-REVIEW (diff, threads, review submission), PULLS-RELEASE (merge dialog and route, release tab and routes, changelog PR, release PR) (R, critic 3 item 17).

Files (may create or edit):
- apps/web/src/pages/pulls/PullsTab.tsx, PullPage.tsx, ReviewWorkspace.tsx, DiffFile.tsx, ChecksList.tsx, MergeDialog.tsx, ReleaseTab.tsx, ChangelogPrDialog.tsx, DeployStatus.tsx, pulls.css, view-model.ts, view-model.test.ts
- apps/web/src/api/pulls.ts
- apps/server/src/routes/api/pulls.ts, pulls.test.ts, release.test.ts

Deliverables:
- PR queue: open, closed, merged or all; base-branch and author filters; columns for draft state, review decision, checks rollup, mergeable state, updated time, and base to head.
- PR detail: description; changed files with viewed state (at most 3,000 files, 100 per page; R, critic 1 D8); a per-file diff from the REST patch (large patches show a "view on GitHub" link); review threads with inline comments on diff lines (LEFT or RIGHT side); reply; resolve and unresolve.
- Review submission: a pending review is built up through inline comments, then submitted as APPROVE, REQUEST_CHANGES or COMMENT. Any submission shows VisibilityWarning first (public repository). Request changes requires a body. Approve is disabled when PullRequest.viewerDidAuthor is true (schema:28185; GitHub forbids self-approval; R, critic 1 D1). Whether request-changes on one's own PR is refused is VERIFY; the server returns GitHub's error.
- Request reviewers (union: true, so existing requests stay; schema:36512; R, critic 1 A11), draft toggle, update branch (with expectedHeadOid; refused when the base is main and the head is staging; R, critic 2 item 22), close and reopen.
- Merge: MergeDialog shows every gate from evaluateGates with its message. The merge button stays disabled until every gate passes. The method is MERGE, SQUASH or REBASE, and expectedHeadOid is sent. For a release base (main), the dialog requires the typed version (section 5.4) and VisibilityWarning. Only merge methods the repository allows are offered (schema:33847, 34185, 34367; R, critic 1 A14). A moved head returns 409: the server pre-checks the head oid, then calls mergePullRequest with expectedHeadOid (schema:16827; R, critic 1 A15). Merges into main need a caller in mainMergers (R, critic 2 item 6).
- Checks: check runs and statuses at the head commit, with links.
- Release tab (potomac-hq): staging against main, showing ahead and behind counts, unreleased entries from CHANGELOG.md, both package versions, the open release PR if one exists, deploy status per environment, and the release PR action. The "behind" count includes release merge commits, and the tab says so (R, critic 3 item 73).
- Changelog PR dialog: line, branch (feat, fix, chore or docs prefix, from conventions.md:11), title and body. VisibilityWarning first. The result links to the PR. The line may not contain CR or LF or start with # or [, and the server builds the bullet (R, critic 2 item 22). Branch names use refs/heads/ (R, critic 1 A5). Commit subjects use a type prefix, with no app name, no trailers and no co-author lines (conventions.md:47-51; R, critic 2 item 23).
- Branch protection: the app is not the enforcement point. Before the merge feature ships, the owner enables protection on main and staging: the five required checks by name, one approval, enforce admins, and no direct pushes (R, critic 2 item 21; critic 3 item 5). GitHub's own merge button bypasses the app's gates.
- Repositories without a REPO_GATES entry show no release tab and no staging actions. Those repositories are default-deny for merges and PR creation into the default branch (R, critic 2 item 7).

Tests:
- view-model.test.ts: gate list display, the merge-enabled decision, and the typed-confirmation rule.
- pulls.test.ts: merge refused with 422 and the failing gate id when any gate fails (base not allowed, release head is not staging, draft, checks not green, changelog missing, mergeable conflicting); merge to main without confirm gets 400; a confirm that differs from the version gets 422; expectedHeadOid mismatch gets 409; a base of main with any head other than staging gets 422 before any GitHub write (asserted by the fake recording zero mutations).
- release.test.ts: changelog PR orchestration with fake gateways asserts the call order (refOid, createRef, readFile, createCommitOnBranch with expectedHeadOid, createPullRequest) and that no merge call happens.
- Also (R, critic 2 item 5; critic 3 item 63): a fork PR whose head is named staging fails release-head; release-pr with a mismatched confirm is 422; the checks route; changelog PR refusal when changelogFile is missing; update-branch refused for main with head staging; approve on one's own PR is refused; a changelog line with a newline is refused.
- gates.test.ts (WP-CORE) covers the gate table, including checkAppId, SKIPPED and NEUTRAL mappings, and default-deny.

Manual checks: diff rendering in light and dark mode; inline comment placement; release tab text.

Live-verify later (owner only):
- Read-only checks against potomac-hq: PR list, checks, release status and deploy status, using the owner's session.
- The changelog PR and release PR flows only after owner approval, on a throwaway repository, never against main (a release PR cannot be sandboxed on potomac-hq; R, critic 2 item 24d).
- Merges are never tested against potomac-hq. A merge test runs only on a throwaway repository in the owner's organisation.

### 3.7 WP-WEB-DISCUSSIONS: browse, participate, polls, convert (owner: discussions-web implementer)

Depends on: WP-CORE (DiscussionGateway, IssueGateway), WP-PLATFORM (store.linkDiscussionIssue, routes registration), WP-WEB-SHELL.

Files (may create or edit):
- apps/web/src/pages/discussions/DiscussionsTab.tsx, DiscussionPage.tsx, NewDiscussionDialog.tsx, PollView.tsx, ConvertDialog.tsx, discussions.css, view-model.ts, view-model.test.ts
- apps/web/src/api/discussions.ts
- apps/server/src/routes/api/discussions.ts, discussions.test.ts

Deliverables:
- List: category filter, answered filter, open, closed or all, and paging.
- Detail: body, comments with paging, reply-to, mark answer (answerable categories only; answered is Discussion.isAnswered, schema:8395), close and reopen with a reason (RESOLVED, OUTDATED or DUPLICATE, VERIFIED values).
- Polls: options with vote counts and percentages; the viewer's vote is marked; the vote button is disabled when viewerCanVote is false. A vote on a public repository needs a confirm, because there is no un-vote route (R, critic 2 item 8).
- Create discussion: category, title and body. VisibilityWarning first.
- Convert to issue: choose the repository (the current one), title and body (prefilled with the discussion link), labels optional. The issue is created, the discussion gets a comment that links the issue, and the pair is stored. No discussion-to-issue mutation exists (grep of the schema), so conversion is createIssue, then addDiscussionComment, then the stored link (R, critic 1 D12). VisibilityWarning is shown first (R, critic 3 item 58). The discussion stays open unless closeDiscussion is set (D13). A discussion that is already converted shows the existing issue and does not create another.
- Discussions disabled on the repository: the tab shows that state and offers no writes. Disabled is read first (RepoInfo.hasDiscussionsEnabled), so DiscussionsDisabledError is raised before any write. GitHub's own error is mapped too (R, critic 3 item 30).

Tests:
- discussions.test.ts: each route in section 5.7 with success, 400 for bad input, 409 when discussions are disabled, and 422 from GitHub.
- Convert orchestration: createIssue receives the discussion URL; addDiscussionComment runs after createIssue; the link is stored once; a second convert returns the existing issue (existing: true).
- view-model.test.ts: poll percentages (no division by zero when there are no votes) and the convert-availability rule.
- Convert: VisibilityWarning is shown, and the reverse link (issue to discussion) is displayed on the issue page (R, critic 3 item 64).

Manual checks: poll display, answer marking, and the convert dialog.

Live-verify later: poll votes, answers and conversion need Discussions enabled. potomac-hq has Discussions disabled (D23), so these are verified on a test repository in the owner's organisation with Discussions enabled. The vote webhook does not exist (D14).

### 3.8 WP-WEB-PLANNING: iterations, sprint view, analytics (owner: planning-web implementer)

Depends on: WP-CORE (planning.ts, ProjectGateway.createField), WP-PLATFORM (routes registration), WP-WEB-SHELL (api/projects-core.ts createField; the ProjectPage tab mounts exist from Wave 0). It no longer depends on WP-WEB-PROJECTS (R, critic 3 item 11).

Files (may create or edit):
- apps/web/src/pages/planning/Sprint.tsx, Analytics.tsx, IterationSetup.tsx, planning.css, view-model.ts, view-model.test.ts
- apps/web/src/api/planning.ts
- apps/server/src/routes/api/planning.ts, planning.test.ts

Deliverables:
- Iteration setup: create an ITERATION field with a start date (Date), a duration in days (1 to 90) and a count (1 to 52). The gateway generates count iterations (title, startDate, duration) and sends ProjectV2IterationFieldConfigurationInput {startDate, duration, iterations} (schema:26430-26439; R, critic 1 A1). Adding, editing and removing the iterations of an existing field was deferred (D47) and is now built (field-edit.ts, 2026-12).
- Sprint view: one column per iteration plus unscheduled. Each column shows item count and, when an estimate field is chosen, the estimate total. Moving an item to an iteration calls setFieldValue with iterationId.
- Analytics: a date window; throughput per week of closed issues and merged PRs; cycle time median and 85th percentile from the time the item joined the board to closed or merged; work in progress by status. The page states that the numbers come from current GitHub state and that no history is stored (D6). Throughput and cycle time count only items on this board (R, critic 3 item 72).

Tests:
- planning.test.ts (WP-CORE) and view-model.test.ts: bucket totals equal the item count; no division by zero for an empty window.
- planning.test.ts (server): count range 1 to 52, duration range 1 to 90, and startDate format.

Manual checks: the sprint layout at 360 px; analytics empty states.

Live-verify later: iteration creation on a throwaway board; the meaning of ProjectV2Item.createdAt for the cycle-time start (VERIFY).

### 3.9 WP-DISCORD: interactions, context menus, buttons, schedules, notifier (owner: discord implementer)

Depends on: WP-CORE (gateways), WP-PLATFORM (sink and worker registration, store methods). Split: DISC-CORE (bot adapter, router, existing commands, /unlink, /project use permission, register.ts), DISC-ACTIONS (context menu, buttons, modals, PR and discussion actions, poll), DISC-SCHEDULES (schedules, standup, report, notifier changes and unmapping, worker task) (R, critic 3 item 17).

Files (may create or edit):
- packages/discord/src/interactions.ts, custom-id.ts, draft-store.ts, commands.ts, handlers.ts, discussion-actions.ts, pull-actions.ts, poll.ts, standup.ts, schedules.ts, notifier.ts, bot.ts, index.ts
- packages/discord/scripts/register.ts
- packages/discord/src/*.test.ts (discord.test.ts updated; bot.test.ts (new, fake discord.js objects); interactions.test.ts, custom-id.test.ts, schedules.test.ts, notifier.test.ts, pull-actions.test.ts, discussion-actions.test.ts, poll.test.ts, standup.test.ts)

Deliverables:
- Adapter split: bot.ts maps discord.js objects to the Interaction type and maps the Reply type back. All decisions live in interactions.ts, which takes DiscordDeps (section 4.5).
- Slash commands: /link (existing; refused while a link exists, so /unlink comes first; R, critic 3 item 48); /unlink (new; Store.unlinkDiscord; the user's channel mappings get titles disabled and the user's schedules are disabled with a reason; R, critic 2 item 15); /project use, /project unuse, /standup and /report require Manage Channels, set through default_member_permissions in the command JSON and checked on the interaction (map gap; R, critic 2 item 14); /project use also needs a readable project for the linked person; /project show; /draft; /board; /promote with autocomplete (cache keyed by githubId and project for 60 seconds, filled by the clicker's own read; with no cache it answers with no choices; R, critic 3 item 47); /discussion show number; /pr list and /pr show number (a repository choice when a channel maps several repositories; R, critic 3 item 66); /standup on HH:MM timezone, and /standup off; /report now.
- Message context menu "Start a discussion" (type MESSAGE): requires a repository mapping for the channel and enabled discussions. The modal is the first response to the interaction (VERIFY: Discord documents no deferral before a modal), so there is no deferral before it. The title is the first line (up to 100 characters); the body is the message quoted, with its permalink and a note that the content will be public. Submitting the modal stores a draft in draft-store (10-minute TTL) and shows an ephemeral confirmation with VisibilityWarning text and the category, with Create and Cancel buttons. Create uses the linked person's token. The confirmation names the source channel and the message author. Only the clicker's own messages are quoted, unless the clicker acknowledges that the author's words will become public. A channel whose mapped repository is not public is refused (R, critic 2 item 18). The create step sends visibilityConfirm (section 5.0).
- Buttons: pv (poll vote, the option id and discussion id in the custom id); dv (discussion summary); pa then pac (approve with confirmation); prc then prm (request changes through a modal with a body); pm then pmc (merge with confirmation; the gates from evaluateGates are shown and the button is refused when a gate fails). Link buttons open GitHub and need no customId. The pa, pac, pm and pmc custom ids carry the head oid shown (40 hex). The action sends it as expectedHeadOid, and a moved head returns 409 and updates the message (R, critic 2 item 12). The pac, pmc and pv steps show VisibilityWarning text and need a confirm, and prc needs a body (R, critic 2 item 8; critic 3 item 57). A merge into main is refused in Discord (D38).
- Notifier (sink "discord"): project item changes use the linked person's token to read the item, so GitHub's REDACTED result removes the title (D9). actor logins are not shown (D8). The notifier also describes assignee and custom-field changes, not only status (map gap; R, critic 3 item 46). Titles, counts and activity are sent only for repositories whose visibility is PUBLIC (D31; R, critic 2 item 1; critic 3 item 2). Private repositories produce no output on any channel, not even generic text. Each send checks the linker's read of the project (cached 5 minutes). When the linker cannot read it, the mapping sends nothing and is flagged. PR notices (opened, merged, review requested) go to channels mapped to the repository. check_suite notices go to release branches only, and are off by default. 403 and 404 are caught and counted inside the sink. The third in a row unmaps the channel, and the owner is told in the next message. Other errors are thrown, and each channel has its own job, so only the failing channel retries (R, critic 3 item 21). Discord has no idempotency key, so a retry after a timeout can duplicate a message (ADR 0005 is at-least-once).
- Schedules: standup (items updated in the last 24 hours, grouped by status; PRs awaiting review) and report (status counts and iteration progress), each at a local time in an IANA timezone. A schedule runs as its creator's token. Only PUBLIC repositories appear in channel output, and private repositories are omitted entirely (D31; R, critic 2 item 1). A schedule whose creator loses the link is disabled with a reason (D22).
- Replies: ephemeral by default for any reply that shows titles or counts. A public reply needs an explicit share action with the visibility check (R, critic 2 item 10). Every post sets allowed_mentions to parse nothing (R, critic 2 item 17). Posts for one job are coalesced per channel (R, critic 3 item 70).
- Custom ids: op|part|part, at most 100 characters (section 4.5). A value above 100 characters throws.

Tests:
- interactions.test.ts: each op and each Interaction kind routes correctly; an unknown op returns an ephemeral error; a button for another person's draft is refused.
- custom-id.test.ts: round trip; a value above 100 characters throws; the separator is rejected inside parts.
- discord.test.ts: the 9 existing tests are kept and updated, plus /project use without ManageChannels is refused, /unlink, the context menu without a mapping is refused, a public repository shows VisibilityWarning text in the confirmation, a merge with a failing gate is refused, and a poll vote updates the message with new counts.
- schedules.test.ts: next-run computation across a daylight-saving change, using fixed zones; a tick claims a schedule once.
- notifier.test.ts: a REDACTED item sends no title; PR notices only for mapped repositories; send failures are counted and the third unmaps the channel.
- standup.test.ts: text is clipped at 2000 characters; private repositories are omitted.
- notifier.test.ts also: a private repository produces no output; @everyone in a title is escaped; the third 403 unmaps the channel (R, critic 2 items 1 and 17).
- bot.test.ts (fake discord.js objects): the command JSON carries default_member_permissions for /project use, /standup and /report (R, critic 3 item 45).

Manual checks: none in this package.

Live-verify later (needs a Discord test guild and bot token):
- Context menu visibility, modal behaviour, the 3 s deadline with real GitHub latency, button behaviour, and slash command registration.
- Manage Channels enforcement with real members (default member permissions are VERIFY).
- Bot permissions Send Messages, View Channels and Embed Links.

### 3.10 WP-CHAT: Slack and Teams incoming webhooks (owner: chat implementer)

Depends on: WP-PLATFORM (store chat methods, sink registration, TokenCipher), WP-CORE (access and ProjectGateway).

Files (may create or edit):
- packages/chat/package.json (new), packages/chat/src/index.ts, notifier.ts, slack.ts, teams.ts, format.ts, signature.ts, channels.ts, url-check.ts, sink.ts, and their *.test.ts files
- apps/server/src/routes/api/chat.ts, chat.test.ts

Deliverables:
- Outbound notifiers: Slack incoming webhooks (text, optional blocks) and Teams incoming webhooks (an Adaptive Card JSON body). One attempt per call; a failed send throws, and each channel has its own job (section 3.2). Errors that are stored or logged use fixed text with the status code only. fetch uses redirect "error" and a timeout, and a sealed URL never appears in last_error (R, critic 2 item 16).
- url-check.ts: a host and path allowlist for each platform (VERIFY the Teams host list, including the Power Automate and Workflows hosts).
- signature.ts: verifySlackSignature (v0, HMAC-SHA256 over the timestamp and raw body, a five-minute window, constant-time compare). The verifier is built and tested but no route is registered (D18).
- channels.ts: create, list and remove mappings. The caller must be able to read the project (access check). The webhook URL is sealed with TokenCipher. The id is SHA-256 over projectNodeId, platform and URL, in hex (D43; R, critic 2 item 14). Removal needs read and write access to the project, not creatorship (R, critic 2 item 14).
- sink.ts: the chat sink for project_item events. The item is read as the linked person (the mapping's creator). Titles appear only for PUBLIC repositories. Private repositories produce no output. A mapping whose creator has lost access sends nothing and is flagged (D31; R, critic 2 item 1).

Tests:
- signature.test.ts: a known vector computed in the test with node:crypto; a timestamp outside the window fails; a changed body fails; a wrong secret fails.
- url-check.test.ts: an accept and reject table, including http, a lookalike host, and a path outside the allowlist.
- format.test.ts: titles appear only for PUBLIC repositories and only when readable. Slack control tokens (<, >, &) and Teams markdown are escaped, and <!channel> and @everyone stay inert (R, critic 2 item 17).
- channels.test.ts: create refuses a project the caller cannot read; the stored URL is sealed (not equal to the input).
- sink.test.ts: a fake fetch; a failing send throws; a private repository sends nothing, and last_error never contains the sealed URL (R, critic 2 items 1 and 16).

Manual checks: none.

Live-verify later (needs a Slack workspace and a Teams channel owned by the owner): real posts, the Teams host allowlist, and the formatting in both clients.

### 3.11 WP-AUTOMATION: explicit workflows with a loop guard (owner: automation implementer)

Depends on: WP-PLATFORM (workflow job kind, store rule methods, workflow task registration), WP-CORE (IssueGateway, PullGateway.itemsFor, ProjectGateway).

Files (may create or edit):
- packages/automation/package.json (new), packages/automation/src/index.ts, rule.ts, catalog.ts, engine.ts, runner.ts, and their *.test.ts files
- apps/server/src/routes/api/automation.ts, automation.test.ts

Deliverables:
- Rule model and validation (section 4.7): three triggers (pull_request.opened, pull_request.merged, issue.closed) and two actions (set_status, set_field). Rules have one project, one to five actions, and a name of 1 to 80 characters.
- Engine: trigger matching. The loop guard comes from scope: no trigger is a project_item event, so a rule's own writes can never trigger a rule (D19). A second guard refuses a second run of the same rule on the same node within 120 seconds (skipped_loop); its key is (rule id, node id). A PR closed without merging does not match pull_request.merged (R, critic 3 item 61).
- Idempotence: the runner reads the current value and records skipped_noop when it already matches.
- Rate cap: 30 runs an hour per rule (skipped_rate beyond that).
- Runner: executes as the rule's creator through that person's token. The runner is the workflow task (section 2.11), not a sink. A ReauthRequired error records paused_reauth and disables the rule with a reason. The creator's later sign-in does not re-enable it; the creator re-enables it (R, critic 3 item 61). A rule whose creator logs out or loses the link is disabled with a reason (R, critic 2 item 15).
- Deny list: a rule whose content is in a repository with denyAutomation in REPO_GATES, or in potomac-hq, is refused at creation and skipped at run time, with no write (R, critic 2 items 3 and 4).
- Routes: list, create, update (enabled, name), delete and runs (section 5.8). Only the creator may update or delete a rule. Anyone who can read the project may list rules.

Tests:
- engine.test.ts: a trigger table; the loop guard; the no-op skip; the rate cap; a rule for another project never matches.
- runner.test.ts: set_status calls setStatus with the expected field and option ids; ReauthRequired pauses the rule; a GraphQL error records failed and does not disable the rule.
- workflow-task.test.ts: a PR closed without merge is skipped; paused_reauth recovers only when the creator re-enables the rule; the loop-guard key is (rule, node); a potomac-hq fixture performs zero writes (R, critic 3 item 61; critic 2 item 4).
- rule.test.ts: validation errors for unknown triggers, zero actions, six actions, and a name longer than 80 characters.
- automation.test.ts: the route table in section 5.8, including 403 for a non-creator.

Manual checks: none.

Live-verify later: one rule on a sandbox project with a sandbox pull request. Never against potomac-hq.

### 3.12 WP-DOCS: documentation, ADRs, configuration (owner: docs implementer)

Depends on: decisions in section 9 confirmed by the owner (drafts may start in Wave 1).

Files (may create or edit):
- README.md (roadmap statuses, with honest labels: built, built and live-verify later, not built)
- CONTEXT.md (glossary: Board, Release, Gate, Invalidation scope, Outbox job, Automation rule, Chat channel, Discord schedule, Discussion link, Workflow, Audience, Project and Milestone; CONTEXT.md lines 17 and 28 change, and Project versus Milestone naming is recorded; R, critic 3 items 35 and 54)
- docs/github-app-setup.md (section 7 tables, with a "why" column and CHANGE markers; Discord bot scopes and permissions; the events block sits between the markers events:start and events:end, which doc-events.test.ts parses)
- docs/operations.md (new: single replica, retention, prune, budgets, backups, the live-verify checklist from section 11; public-preview events (D14); redelivery limits (R, critic 1 D7); the owner's branch protection steps; the single-replica limits)
- docs/privacy-and-visibility.md (new: section 8 rules as a reference page)
- docs/adr/0005-outbox-at-least-once.md, 0006-live-feed-read-scoping.md (amends ADR 0004 section 3), 0007-visibility-and-titles.md (amends ADR 0004 section 4), 0008-release-is-configuration.md, 0009-no-history-store.md (amends ADR 0001 consequences), 0010-hashed-secrets.md, 0011-workflows.md (amends ADR 0004 section 2: automation is not a sink), and the amendments listed in section 12 (ADR 0001 decision list, ADR 0002 line 17, ADR 0003 lines 19 and 26, ADR 0004 sections 2 to 4)
- .env.example (every new variable, including REPO_GATES, TOKEN_ENCRYPTION_KEY_PREVIOUS, DELIVERY_RETENTION_DAYS, DISCORD and chat settings)

Deliverables: the documents above, consistent with the code after each WP merges. The events list in docs/github-app-setup.md is the one tested by doc-events.test.ts (WP-PLATFORM).

Tests: none of its own. doc-events.test.ts (WP-PLATFORM) is the check.

Manual checks: each README roadmap line matches the status recorded in section 11.

Live-verify later: none.

## 4. Shared contracts

These signatures are the contract. Wave 0 creates them as exported types with stub bodies that throw "not implemented". Implementers may add members but may not change or remove these.

### 4.1 Core (packages/core)

```ts
// types.ts (additions)
export interface Actor { id: string; login: string }
export interface Page<T> { items: T[]; nextCursor: string | null }
export type CheckState = "SUCCESS" | "FAILURE" | "PENDING";   // R, critic 1 A13: SUCCESS and SKIPPED map to SUCCESS; NEUTRAL passes since 2026-12 (D65); FAILURE, TIMED_OUT, CANCELLED, STARTUP_FAILURE, ACTION_REQUIRED and STALE map to FAILURE; no conclusion yet maps to PENDING
export interface CheckItem { name: string; kind: "CHECK_RUN" | "STATUS"; state: CheckState; url: string | null; appId: number | null }   // appId from CheckRun.checkSuite.app.databaseId (schema:2617, 1122); null for STATUS (R, critic 2 item 13)
export interface CheckSummary { headOid: string | null; checks: CheckItem[] }
export type FieldValueInput = { text?: string; number?: number; date?: string; singleSelectOptionId?: string; multiSelectOptionIds?: string[]; iterationId?: string }; // exactly one key
export type NewFieldInput =
  | { name: string; dataType: "TEXT" | "NUMBER" | "DATE" }
  | { name: string; dataType: "SINGLE_SELECT"; options: { name: string; color: string; description?: string }[] }
  | { name: string; dataType: "MULTI_SELECT"; options: { name: string; color: string; description?: string }[] }
  | { name: string; dataType: "ITERATION"; startDate: string; durationDays: number; count: number };   // ITERATION: the gateway builds the iterations list (schema:26430-26439); option descriptions are sent as "" when absent (schema:26749-26750). MULTI_SELECT: schema:5992, 25557 (R, critic 1 A1-A3)
export class AssigneeConflictError extends Error {}     // HTTP 409
export class GateFailedError extends Error { constructor(public gate: string, message: string) { super(message); } }   // HTTP 422
export class GraphQLWriteBlockedError extends Error {}  // thrown by guardReadOnly
export class DiscussionsDisabledError extends Error {}  // HTTP 409; thrown by DiscussionGateway when enabled is false

// rest.ts
export interface RestResponse<T> { status: number; data: T; headers: Record<string, string | undefined> }
export type RestFn = <T = unknown>(route: string, params?: Record<string, unknown>) => Promise<RestResponse<T>>;
export class GitHubRequestError extends Error { constructor(public status: number, message: string, public retryAfterSec?: number) { super(message); } }

// graphql.ts
// GraphQLFn (R, critic 3 item 22): (query, variables) => Promise<{ data: T; rateLimit?: { cost: number; remaining: number; limit: number; resetAt: string } }>.
// GraphQL errors arrive as GraphQLRequestError { type: string | null; message: string; status: number | null }, which graphql.ts maps (R, critic 3 item 23).
export function guardReadOnly(gql: GraphQLFn): GraphQLFn;
export function pageAll<T>(
  fetchPage: (after: string | null) => Promise<{ nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }>,
  max?: number,
): Promise<T[]>;

// gateways.ts
export interface ReadGateways { projects: ProjectGateway; repos: RepoGateway; issues: IssueGateway; pulls: PullGateway; discussions: DiscussionGateway; access: AccessGateway }   // each member is the read-only view of its gateway: write methods are absent from the type (R, critic 3 item 24)
export interface ActingGateways extends ReadGateways { rest: RestFn }
export function createActingGateways(deps: { gql: GraphQLFn; rest: RestFn }): ActingGateways;
export function createReadGateways(gql: GraphQLFn): ReadGateways;   // every gql is wrapped by guardReadOnly; REST methods throw

// gateway.ts: ProjectGateway
class ProjectGateway {
  constructor(gql: GraphQLFn)
  listProjects(owner: string, max?: number): Promise<ProjectSummary[]>
  createProject(owner: string, title: string): Promise<ProjectSummary>
  findProject(owner: string, number: number): Promise<ProjectSummary & { owner: string }>
  findProjectId(owner: string, number: number): Promise<string>
  getProject(id: string, archived?: "exclude" | "include" | "only"): Promise<Project>
  getProjectOwner(id: string): Promise<string>
  updateProject(id: string, input: { title?: string; shortDescription?: string; readme?: string; closed?: boolean }): Promise<void>
  getItem(itemId: string): Promise<ProjectItem & { project: { id: string; title: string; url: string } }>
  createDraft(projectId: string, title: string, body?: string, assigneeIds?: string[]): Promise<ProjectItem>
  updateDraft(itemId: string, input: { title?: string; body?: string }): Promise<void>
  promoteDraft(itemId: string, repo: string): Promise<ProjectItem>
  addItem(projectId: string, contentId: string): Promise<ProjectItem>
  setStatus(projectId: string, itemId: string, fieldId: string, optionId: string): Promise<void>
  setFieldValue(projectId: string, itemId: string, fieldId: string, value: FieldValueInput): Promise<void>
  clearFieldValue(projectId: string, itemId: string, fieldId: string): Promise<void>
  setAssignees(itemId: string, assigneeIds: string[], expectedAssigneeIds: string[]): Promise<void>   // AssigneeConflictError when the current list differs
  assignToMe(itemId: string): Promise<void>
  setArchived(projectId: string, itemId: string, archived: boolean): Promise<void>
  deleteItem(projectId: string, itemId: string): Promise<void>
  moveItem(projectId: string, itemId: string, afterItemId: string | null): Promise<void>
  createField(projectId: string, input: NewFieldInput): Promise<ProjectField>
  renameField(fieldId: string, name: string): Promise<void>
  deleteField(fieldId: string): Promise<void>
}

// repos.ts: RepoGateway
export interface RepoInfo { id: string; owner: string; name: string; nameWithOwner: string; visibility: "PUBLIC" | "PRIVATE" | "INTERNAL"; defaultBranch: string | null; archived: boolean; viewerPermission: string | null; hasDiscussionsEnabled: boolean }
export interface Label { id: string; name: string; color: string; description: string | null }
export interface MilestoneInfo { id: string; number: number; title: string; state: "OPEN" | "CLOSED"; dueOn: string | null /* DateTime, schema:17296 */; description: string | null; openIssues: number /* openIssueCount, schema:17334 */; closedIssues: number /* closedIssueCount, schema:17279 */ }   // R, critic 1 A6
export interface DeploymentInfo { environment: string; state: string; createdAt: string; url: string | null }   // from latestStatus { state environmentUrl } (schema:7780, 8168, 8159); a Deployment has no state field (R, critic 1 A10)
class RepoGateway {
  constructor(gql: GraphQLFn, rest?: RestFn)
  getRepo(owner: string, name: string): Promise<RepoInfo>
  listRepos(owner: string): Promise<RepoInfo[]>   // pageAll, up to 2,000 repositories (R, critic 3 item 28)
  listLabels(repoId: string, first?: number): Promise<Label[]>
  createLabel(repoId: string, input: { name: string; color: string; description?: string }): Promise<Label>
  updateLabel(labelId: string, input: { name?: string; color?: string; description?: string }): Promise<void>
  deleteLabel(labelId: string): Promise<void>
  listMilestones(owner: string, name: string, state: "OPEN" | "CLOSED" | "ALL", first?: number): Promise<MilestoneInfo[]>
  createMilestone(owner: string, name: string, input: { title: string; description?: string; dueOn?: string }): Promise<MilestoneInfo>          // REST
  updateMilestone(owner: string, name: string, number: number, input: { title?: string; description?: string; dueOn?: string | null; state?: "open" | "closed" }): Promise<void>  // REST
  deleteMilestone(owner: string, name: string, number: number): Promise<void>   // REST
  orgMembers(owner: string, first?: number): Promise<Actor[]>   // no query argument (schema:22072-22086); the caller filters (R, critic 1 A7)
  readFile(owner: string, name: string, ref: string, path: string): Promise<string | null>
  refOid(owner: string, name: string, qualifiedRef: string): Promise<string | null>
  compare(owner: string, name: string, base: string, head: string): Promise<{ aheadBy: number; behindBy: number }>
  branchChecks(owner: string, name: string, qualifiedRef: string): Promise<CheckSummary>
  deployments(owner: string, name: string, first?: number): Promise<DeploymentInfo[]>
}

// issues.ts: IssueGateway
export interface IssueSummary { id: string; number: number; title: string; state: "OPEN" | "CLOSED"; url: string; labels: Label[]; milestone: { number: number; title: string } | null; assignees: Actor[]; updatedAt: string; closedAt: string | null }
export interface IssueDetail extends IssueSummary { body: string; author: string | null; parent: { number: number; title: string } | null; subIssues: IssueSummary[]; subIssuesCompleted: number; subIssuesTotal: number; projectItems: { id: string; projectId: string; projectTitle: string }[] }
export interface CommentInfo { id: string; author: string | null; body: string; createdAt: string; url: string | null }
export interface IssueFilter { states?: ("OPEN" | "CLOSED")[]; labels?: string[]; milestoneNumber?: string; assignee?: string; first?: number; after?: string | null }   // schema:14782 (labels is a list), 14795 (milestoneNumber is a String); R, critic 1 A8
class IssueGateway {
  constructor(gql: GraphQLFn)
  list(owner: string, name: string, filter: IssueFilter): Promise<Page<IssueSummary>>
  get(owner: string, name: string, number: number): Promise<IssueDetail>
  getByNodeId(id: string): Promise<IssueDetail | null>   // null when the viewer cannot see it
  create(repoId: string, input: { title: string; body?: string; labelIds?: string[]; milestoneId?: string | null; assigneeIds?: string[]; parentIssueId?: string }): Promise<IssueSummary>
  update(issueId: string, input: { title?: string; body?: string; state?: "OPEN" | "CLOSED"; labelIds?: string[]; milestoneId?: string | null }): Promise<void>
  setAssignees(issueId: string, assigneeIds: string[], expectedAssigneeIds: string[]): Promise<void>
  comments(issueId: string, first?: number): Promise<CommentInfo[]>
  addComment(subjectId: string, body: string): Promise<CommentInfo>
  addSubIssue(parentId: string, subIssueId: string, replaceParent?: boolean): Promise<void>
  removeSubIssue(parentId: string, subIssueId: string): Promise<void>
}

// pulls.ts: PullGateway
export interface PullSummary { id: string; number: number; title: string; url: string; state: "OPEN" | "CLOSED" | "MERGED"; isDraft: boolean; author: string | null; baseRef: string; headRef: string; headOid: string | null; isCrossRepository: boolean /* schema:27647 */; headRepository: string | null /* schema:27625 */; reviewDecision: string | null; checksState: CheckState | null; mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"; mergeStateStatus: string; updatedAt: string; labels: Label[]; milestone: { number: number; title: string } | null; assignees: Actor[] }
export interface ReviewThread { id: string; path: string; line: number | null; side: "LEFT" | "RIGHT"; resolved: boolean; outdated: boolean; comments: CommentInfo[] }
export interface PullDetail extends PullSummary { body: string; reviewRequests: Actor[]; latestReviews: { author: string | null; state: string; submittedAt: string | null }[]; threads: ReviewThread[]; viewerPendingReviewId: string | null; files: { path: string; additions: number; deletions: number; changeType: string; viewed: string }[]; checks: CheckSummary; commits: number; projectItems: { id: string; projectId: string; projectTitle: string }[] }
export interface PullFile { path: string; status: string; additions: number; deletions: number; patch: string | null }
export interface ChangelogPrInput { repoId: string; owner: string; name: string; baseRef: string; branch: string; title: string; body: string; changelogFile: string; line: string }
class PullGateway {
  constructor(gql: GraphQLFn, rest?: RestFn)
  list(owner: string, name: string, filter: { states?: ("OPEN" | "CLOSED" | "MERGED")[]; baseRef?: string; first?: number; after?: string | null }): Promise<Page<PullSummary>>
  get(owner: string, name: string, number: number): Promise<PullDetail>
  getByNodeId(id: string): Promise<PullDetail | null>
  files(owner: string, name: string, number: number, page: number, perPage?: number): Promise<PullFile[]>   // REST, with patch
  create(repoId: string, input: { title: string; body?: string; baseRef: string; headRef: string; draft?: boolean }): Promise<PullSummary>
  createChangelogPr(input: ChangelogPrInput): Promise<PullSummary>
  submitReview(pullId: string, input: { event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body?: string }): Promise<void>   // submits the viewer's pending review when one exists
  addThread(pullId: string, input: { path: string; line: number; side: "LEFT" | "RIGHT"; body: string }): Promise<void>
  replyToThread(threadId: string, body: string): Promise<void>
  setThreadResolved(threadId: string, resolved: boolean): Promise<void>
  requestReviewers(pullId: string, userIds: string[]): Promise<void>   // union: true (schema:36512); without it, existing requests are removed (R, critic 1 A11)
  setDraft(pullId: string, draft: boolean): Promise<void>
  updateBranch(pullId: string, expectedHeadOid: string): Promise<void>
  setState(pullId: string, state: "OPEN" | "CLOSED"): Promise<void>
  merge(pullId: string, input: { method: "MERGE" | "SQUASH" | "REBASE"; expectedHeadOid: string; commitHeadline?: string }): Promise<{ mergedAt: string | null }>
  findOpen(owner: string, name: string, baseRef: string, headRef: string): Promise<PullSummary | null>
  itemsFor(contentId: string): Promise<{ id: string; projectId: string }[]>
}

// gates.ts
export interface RepoGateConfig { repository: string; stagingBranch: string; mainBranch: string; requiredChecks: string[]; changelogFile: string | null; versionFile: string | null; dependabotExempt: boolean; checkAppId: number; mainMergers: string[]; denyWrites: ("labels" | "milestones" | "branches" | "settings")[]; denyAutomation: boolean }   // checkAppId 15368 is the GitHub Actions app (VERIFY); R, critic 2 items 6, 13, 20, 3-4
export function parseRepoGates(json: string | undefined): RepoGateConfig[];   // throws on malformed input
export type GateId = "base-allowed" | "release-head" | "open" | "not-draft" | "mergeable" | "checks" | "changelog" | "release-version" | "confirm" | "merge-state" | "merge-method" | "main-merger" | "cross-repo" | "config";
export interface GateInput { config: RepoGateConfig; baseRef: string; headRef: string; isDraft: boolean; state: "OPEN" | "CLOSED" | "MERGED"; mergeable: string; authorLogin: string | null; isCrossRepository: boolean; mergeStateStatus: string; allowedMethods: ("MERGE" | "SQUASH" | "REBASE")[]; viewerDidAuthor: boolean; viewerLogin: string | null; changedFiles: string[]; checks: CheckSummary; headVersion: string | null; mainUnreleasedHasEntries: boolean | null; headVersionHasEntries: boolean | null; confirm: string | null }
export interface GateResult { ok: boolean; gates: { id: GateId; passed: boolean; message: string }[] }
export function evaluateGates(input: GateInput): GateResult;

// changelog.ts
export function unreleasedEntries(md: string): string[];
export function sectionHasEntries(md: string, heading: string): boolean;
export function insertUnreleasedLine(md: string, line: string): string;   // appends "- <line>" as the last bullet under "## [Unreleased]"; throws if the heading is missing
export function versionOf(packageJson: string): string;

// releases.ts
export interface ReleaseStatus { config: RepoGateConfig; staging: { oid: string | null; version: string | null }; main: { oid: string | null; version: string | null }; aheadBy: number; behindBy: number; unreleased: string[]; openReleasePr: PullSummary | null; deployments: DeploymentInfo[] }
export function releaseStatus(deps: { repos: RepoGateway; pulls: PullGateway }, config: RepoGateConfig, owner: string, name: string): Promise<ReleaseStatus>;

// discussions.ts: DiscussionGateway
export interface Category { id: string; name: string; emoji: string; isAnswerable: boolean }
export interface DiscussionSummary { id: string; number: number; title: string; url: string; state: "OPEN" | "CLOSED"; answered: boolean; category: Category; author: string | null; updatedAt: string; commentCount: number; hasPoll: boolean }
export interface PollInfo { id: string; question: string; totalVotes: number; viewerHasVoted: boolean; viewerCanVote: boolean; options: { id: string; text: string; votes: number }[] }
export interface DiscussionDetail extends DiscussionSummary { body: string; poll: PollInfo | null; comments: (CommentInfo & { isAnswer: boolean })[] }
class DiscussionGateway {
  constructor(gql: GraphQLFn)
  enabled(owner: string, name: string): Promise<boolean>
  categories(owner: string, name: string): Promise<Category[]>
  list(owner: string, name: string, filter: { categoryId?: string; answered?: boolean; states?: ("OPEN" | "CLOSED")[]; first?: number; after?: string | null }): Promise<Page<DiscussionSummary>>
  get(owner: string, name: string, number: number): Promise<DiscussionDetail>
  create(repoId: string, input: { categoryId: string; title: string; body: string }): Promise<DiscussionSummary>
  comment(discussionId: string, body: string, replyToId?: string): Promise<CommentInfo>
  vote(pollOptionId: string): Promise<void>
  markAnswer(commentId: string): Promise<void>
  setState(discussionId: string, state: "OPEN" | "CLOSED", reason?: "RESOLVED" | "OUTDATED" | "DUPLICATE"): Promise<void>
}

// access.ts
export class AccessGateway {
  constructor(gql: GraphQLFn)
  repositoryPermission(repoNodeId: string): Promise<string | null>
  canReadRepository(repoNodeId: string): Promise<boolean>
}

// planning.ts (pure)
export interface IterationBucket { iterationId: string | null; title: string; startDate: string | null; durationDays: number | null; items: number; estimateTotal: number | null; completed: boolean }
export function iterationBuckets(project: Project, opts: { iterationFieldId: string; estimateFieldId?: string | null; today: string }): IterationBucket[];
export interface CycleStats { count: number; medianDays: number | null; p85Days: number | null }
export function cycleStats(samples: { startedAt: string; endedAt: string }[]): CycleStats;
export function throughputByWeek(endedAt: string[], sinceIso: string, untilIso: string): { weekStart: string; count: number }[];
export function wipByStatus(project: Project): { status: string; count: number }[];

// budget.ts
export class RequestBudget {
  constructor(opts: { perHour: number; reserve: number; now?: () => number })   // defaults: perHour 5000, reserve 0.2
  take(points?: number, resource?: "core" | "graphql"): boolean
  observe(resource: "core" | "graphql", remaining: number, limit: number, resetEpochSec: number): void   // REST headers, or rateLimit { cost remaining limit resetAt } for GraphQL (R, critic 3 item 22)
  pause(untilMs: number): void
  pausedUntil(): number | null
}
```

### 4.2 Sync (packages/sync)

```ts
// events.ts
export type Subject = "project_item" | "projects_v2" | "issue" | "sub_issue" | "pull_request" | "pull_request_review"
  | "pull_request_review_comment" | "pull_request_review_thread" | "discussion" | "discussion_comment" | "label" | "milestone"
  | "check_run" | "check_suite" | "commit_status" | "deployment_status" | "push" | "release" | "installation";
/** What reaches sinks. Ids and kind only: no titles, URLs, actor logins or repository names (ADR 0001, map). */
export interface JobEvent {
  deliveryId: string; kind: string; subject: Subject; action: string;
  installationId: number | null; owner: string | null;
  nodeId: string | null; projectNodeId: string | null; contentNodeId: string | null;
  repositoryNodeId: string | null; headSha: string | null;
}
export type Invalidation = Pick<JobEvent, "kind" | "nodeId" | "projectNodeId" | "repositoryNodeId">;   // no owner (ADR 0004 section 3; R, critic 3 item 26)
export function toInvalidation(e: JobEvent): Invalidation;   // project_item events: nodeId is null (section 2.3). nodeId is the changed object's node id, including child objects (review comments and threads, check runs, check suites, statuses); clients refetch on kind alone (VERIFY in LV3; R, critic 3 item 26)

// normalize.ts
export const SUBJECTS: Record<string, { subject: Subject; key: string | null }>;   // table in section 7.2
export const HANDLED_EVENTS: string[];                                             // Object.keys(SUBJECTS)
export function normalizeWebhook(eventName: string, deliveryId: string, payload: Record<string, unknown>): JobEvent | null;
export function sinksFor(e: JobEvent): string[];   // any of "live-feed", "discord", "chat", "automation"

// processor.ts
export interface Outbox { enqueue(input: { deliveryId: string; eventName: string; event: JobEvent; sinks: string[]; now: number }): Promise<boolean> }  // false when the delivery already exists; the same signature as Store.enqueueEvent (R, critic 3 item 18)
export interface EventSink { readonly name: string; handle(event: JobEvent): Promise<void> }
export type ProcessResult = "ignored" | "duplicate" | "queued";
export interface Logger { warn(obj: unknown, msg?: string): void; error(obj: unknown, msg?: string): void; info?(obj: unknown, msg?: string): void }
export class EventProcessor { constructor(outbox: Outbox, log?: Logger); process(eventName: string, deliveryId: string, payload: Record<string, unknown>): Promise<ProcessResult> }

// outbox-worker.ts
export interface OutboxJob { id: string; sink: string; attempts: number; event: JobEvent }
export interface OutboxStore {
  claimJobs(o: { limit: number; now: number; leaseMs: number }): Promise<OutboxJob[]>
  completeJob(id: string): Promise<void>
  failJob(id: string, o: { error: string; nextAttemptAt: number; dead: boolean }): Promise<void>
}
export class OutboxWorker { constructor(o: { store: OutboxStore; sinks: EventSink[]; log: Logger; now?: () => number; leaseMs?: number; maxAttempts?: number; batch?: number }); tick(): Promise<number> }
export function backoffMs(attempt: number, jitterMs: number): number;   // min(3600000, 5000 * 2^(attempt-1)) + jitterMs
// worker.ts (R, critic 3 items 12-13)
export interface WorkerTask { name: string; everyMs: number | "continuous"; run(now: number): Promise<void> }
export interface MappingChecker { kind: "discord" | "chat"; check(now: number): Promise<void> }   // reconcile calls each registered checker
export function registerTask(t: WorkerTask): void;   // each package's register function calls it; main.ts calls the register functions (section 10.5)
```

### 4.3 Store (packages/store/src/types.ts)

The store declares its own copy of the JobEvent shape (same fields as 4.2) so that packages stay independent. Store methods replace markDelivery, and every other method in the existing interface is kept.

```ts
export interface OutboxEvent { deliveryId: string; kind: string; subject: string; action: string; installationId: number | null; owner: string | null; nodeId: string | null; projectNodeId: string | null; contentNodeId: string | null; repositoryNodeId: string | null; headSha: string | null }
export interface ChannelRepo { channelId: string; repositoryFullName: string; repositoryNodeId: string; defaultCategoryId: string | null; linkedBy: number }
export interface DiscordSchedule { id: string; channelId: string; kind: "standup" | "report"; localTime: string; timezone: string; createdBy: number; enabled: boolean; nextRunAt: number; lastRunAt: number | null }
export interface ChatChannel { id: string; platform: "slack" | "teams"; projectNodeId: string; owner: string; installationId: number | null; webhookUrlSealed: string; linkedBy: number; createdAt: number }
export interface AutomationRule { id: string; owner: string; projectNodeId: string; name: string; enabled: boolean; definition: unknown; createdBy: number; disabledReason: string | null; createdAt: number; updatedAt: number }
export interface AutomationRun { id: number; ruleId: string; deliveryId: string; nodeId: string; status: "ok" | "failed" | "skipped_loop" | "skipped_rate" | "skipped_noop" | "paused_reauth"; error: string | null; createdAt: number }

export interface Store {
  // delivery ledger and outbox (one transaction)
  enqueueEvent(input: { deliveryId: string; eventName: string; event: OutboxEvent; sinks: string[]; now: number }): Promise<boolean>
  claimJobs(o: { limit: number; now: number; leaseMs: number }): Promise<{ id: string; sink: string; attempts: number; event: OutboxEvent }[]>
  completeJob(id: string): Promise<void>
  failJob(id: string, o: { error: string; nextAttemptAt: number; dead: boolean }): Promise<void>
  // identities (unchanged)
  upsertUser(user: UserRecord): Promise<void>
  getUser(githubId: number): Promise<UserRecord | null>
  // sessions: the stored value is the SHA-256 of the raw id
  createSession(githubId: number, ttlMs: number): Promise<string>        // returns the raw id for the cookie
  getSessionUser(rawSessionId: string): Promise<number | null>
  deleteSession(rawSessionId: string): Promise<void>
  // Discord linking: link codes stored hashed
  createLinkCode(discordUserId: string, ttlMs: number): Promise<string>  // returns the raw code
  consumeLinkCode(rawCode: string): Promise<string | null>
  linkDiscord(discordUserId: string, githubId: number): Promise<void>
  unlinkDiscord(discordUserId: string): Promise<void>   // also sets titlesDisabled on mappings the user linked, and disables that user's schedules with a reason (R, critic 3 item 20; critic 2 item 15)
  githubIdForDiscord(discordUserId: string): Promise<number | null>
  // Discord channels
  setChannelProject(m: ChannelMapping): Promise<void>
  getChannelProject(channelId: string): Promise<ChannelMapping | null>
  channelsForProject(projectId: string): Promise<ChannelMapping[]>
  clearChannelProject(channelId: string): Promise<void>
  setChannelRepo(r: ChannelRepo): Promise<void>
  removeChannelRepo(channelId: string, repositoryFullName: string): Promise<void>
  reposForChannel(channelId: string): Promise<ChannelRepo[]>
  channelsForRepo(repositoryNodeId: string): Promise<ChannelRepo[]>
  // Discord schedules
  upsertSchedule(s: DiscordSchedule): Promise<void>
  deleteSchedule(id: string): Promise<void>
  schedulesForChannel(channelId: string): Promise<DiscordSchedule[]>
  claimDueSchedules(now: number, limit: number): Promise<DiscordSchedule[]>   // advances nextRunAt atomically
  // mapping flags and listing (R, critic 3 item 20)
  setChannelFlags(f: { kind: "discord" | "chat"; id: string; titlesDisabled: boolean; failureCount: number; ownerNoticePending: boolean }): Promise<void>
  listAllMappings(): Promise<{ kind: "discord" | "chat"; id: string; projectNodeId: string | null; linkedBy: number }[]>
  // discussion-to-issue links (ids only)
  linkDiscussionIssue(discussionId: string, issueId: string, linkedBy: number): Promise<void>   // idempotent for the same pair; throws for a different issue
  issueForDiscussion(discussionId: string): Promise<{ issueId: string; linkedBy: number } | null>
  discussionForIssue(issueId: string): Promise<{ discussionId: string } | null>   // the reverse link on the issue page (R, critic 3 item 20)
  // chat channels
  setChatChannel(c: ChatChannel): Promise<void>
  deleteChatChannel(id: string): Promise<void>
  getChatChannel(id: string): Promise<ChatChannel | null>
  chatChannelsForProject(projectNodeId: string): Promise<ChatChannel[]>
  // automation
  saveRule(r: AutomationRule): Promise<void>
  getRule(id: string): Promise<AutomationRule | null>
  rulesForProject(projectNodeId: string): Promise<AutomationRule[]>
  rulesForOwner(owner: string): Promise<AutomationRule[]>
  deleteRule(id: string): Promise<void>
  recordRun(r: { ruleId: string; deliveryId: string; nodeId: string; status: AutomationRun["status"]; error: string | null; now: number }): Promise<void>
  countRunsSince(ruleId: string, sinceMs: number): Promise<number>
  hasRecentRunForNode(ruleId: string, nodeId: string, sinceMs: number): Promise<boolean>
  listRuns(ruleId: string, limit: number): Promise<AutomationRun[]>
  // installations
  upsertInstallation(i: { installationId: number; accountLogin: string; status: "active" | "suspended" | "deleted"; now: number }): Promise<void>
  installationStatus(installationId: number): Promise<string | null>
  clearInstallation(installationId: number): Promise<void>   // nulls installation_id on Discord and chat mappings
  // sync metadata
  setWatermark(scope: string, cursor: string | null, reconciledAt: number): Promise<void>
  getWatermark(scope: string): Promise<{ cursor: string | null; reconciledAt: number } | null>
  // pruning (section 6.3)
  prune(o: { now: number; deliveryDays: number; doneJobDays: number; deadJobDays: number; runDays: number }): Promise<Record<string, number>>
  close(): Promise<void>
}
```

Existing types ChannelMapping, GitHubTokens and UserRecord are unchanged. The Postgres pool gets an error listener.

### 4.4 Server ports (apps/server/src/ports.ts)

```ts
export interface GitHubPort {
  authorizeUrl(state: string): string
  completeLogin(code: string): Promise<{ githubId: number; login: string }>
  forUser(githubId: number): Promise<ActingGateways>         // user token, budgeted (section 2.5); refreshed through UserTokens, serialized per user (D41; R, critic 1 D2)
  // forInstallation is removed: no caller remains after D9 (R, critic 2 item 11; critic 3 item 25)
  installationIdForOwner(owner: string): Promise<number | null>
  viewerCanRead(githubId: number, repositoryNodeId: string): Promise<boolean>   // cached 5 minutes; user token only, so installation identities never reach it (R, critic 2 item 24b); a null node is no access (R, critic 1 D3)
}
```

`gatewayForUser` and `gatewayForInstallation` are removed. Route handlers call `(await github.forUser(req.githubId!)).projects` and so on. GitHubRequestError wraps Octokit's RequestError (status and retry-after), and GraphQL errors arrive as GraphQLRequestError (section 4.1). github.ts owns both adapters, with tests. Budgets are observed through an Octokit request hook that reads headers for REST and GraphQL (R, critic 3 items 22 and 23).

### 4.5 Discord (packages/discord/src/interactions.ts, custom-id.ts, draft-store.ts)

```ts
export interface DiscordDeps {
  store: Store
  forUser(githubId: number): Promise<ActingGateways>
  installationIdForOwner(owner: string): Promise<number | null>
  viewerCanRead(githubId: number, repositoryNodeId: string): Promise<boolean>
  publicUrl: string
  now: () => number
  drafts: DraftStore
}
export type Interaction =
  | { kind: "autocomplete"; command: string; focused: string; options: Record<string, string | number | boolean | undefined>; channelId: string; userId: string }
  | { kind: "command"; command: string; subcommand: string | null; options: Record<string, string | number | boolean | undefined>; channelId: string; guildId: string | null; userId: string; memberCanManageChannels: boolean }
  | { kind: "message_command"; command: string; targetMessageId: string; targetContent: string; targetUrl: string; channelId: string; guildId: string | null; userId: string }
  | { kind: "button"; customId: string; channelId: string; messageId: string | null; userId: string }
  | { kind: "modal"; customId: string; fields: Record<string, string>; channelId: string; userId: string }
export interface ActionRow { buttons: { customId?: string; url?: string; label: string; style: "primary" | "secondary" | "success" | "danger" | "link"; disabled?: boolean }[] }   // at most 5 buttons per row (VERIFIED)
export interface Embed { title?: string; description?: string; url?: string; fields?: { name: string; value: string; inline?: boolean }[]; footer?: string }
export type Reply =
  | { type: "message"; content: string; ephemeral?: boolean; components?: ActionRow[]; embeds?: Embed[] }   // ephemeral defaults to true when content shows titles or counts (R, critic 2 item 10)
  | { type: "update"; content?: string; components?: ActionRow[]; embeds?: Embed[] }   // edits the message the button is on
  | { type: "modal"; customId: string; title: string; fields: { id: string; label: string; style: "short" | "paragraph"; value?: string; required: boolean; maxLength: number }[] }
  | { type: "choices"; choices: { name: string; value: string }[] }
  | { type: "defer_update" }
export function handleInteraction(deps: DiscordDeps, i: Interaction): Promise<Reply>

// custom-id.ts: "op|part|part", at most 100 characters (VERIFIED Discord limit)
export const OPS = { pollVote: "pv", discussionView: "dv", prApprove: "pa", prApproveConfirm: "pac", prChanges: "prc", prChangesModal: "prm", prMerge: "pm", prMergeConfirm: "pmc", discussionCreateConfirm: "dcc", discussionCreateModal: "dcm" } as const
export function encodeCustomId(op: string, ...parts: string[]): string    // throws above 100 characters or when a part contains "|"
export function decodeCustomId(id: string): { op: string; parts: string[] } | null

// draft-store.ts: in process, 10-minute default TTL (D27 notes single replica)
export interface DraftStore { put(value: unknown, ttlMs?: number): string; take<T>(id: string): T | null }
```

Button ids carry node ids, and the head oid shown on approve and merge confirmations (40 hex; R, critic 2 item 12). Every operation re-reads the target through GitHub as the clicking person (VERIFY: Discord sends the clicking user's id on every component interaction, which is the basis for the link lookup).

### 4.6 Chat (packages/chat)

```ts
export interface ChatMessage { text: string; blocks?: unknown[] }
export interface ChatNotifier { readonly platform: "slack" | "teams"; send(webhookUrl: string, message: ChatMessage, fetchFn?: typeof fetch): Promise<void> }
export function verifySlackSignature(o: { signingSecret: string; timestamp: string; rawBody: string; signature: string; nowSec: number }): boolean
export function validateWebhookUrl(platform: "slack" | "teams", url: string): { ok: true } | { ok: false; reason: string }
export class ChatChannels {
  constructor(deps: { store: Store; cipher: { seal(s: string): string; open(s: string): string }; forUser(githubId: number): Promise<ActingGateways>; now: () => number })
  create(githubId: number, input: { platform: "slack" | "teams"; webhookUrl: string; projectNodeId: string; owner: string }): Promise<{ id: string }>
  list(githubId: number, projectNodeId: string): Promise<{ id: string; platform: "slack" | "teams"; createdAt: number }[]>
  remove(githubId: number, id: string): Promise<void>
}
export function chatSink(deps: { store: Store; cipher: { open(s: string): string }; notifiers: Record<"slack" | "teams", ChatNotifier>; forUser(githubId: number): Promise<ActingGateways> }): EventSink   // one sink per mapping, named chat:<id> (section 3.2; R, critic 3 item 21)
```

### 4.7 Automation (packages/automation)

```ts
export type TriggerKind = "pull_request.opened" | "pull_request.merged" | "issue.closed"
export type ActionDef = { type: "set_status"; fieldId: string; optionId: string } | { type: "set_field"; fieldId: string; value: FieldValueInput }
export interface AutomationRuleDef { projectNodeId: string; owner: string; name: string; trigger: TriggerKind; actions: ActionDef[] }   // 1 to 5 actions; name 1 to 80 characters
export function validateRule(input: unknown): { ok: true; rule: AutomationRuleDef } | { ok: false; errors: string[] }
export function matchTrigger(rule: AutomationRuleDef, event: JobEvent): boolean   // pull_request.merged matches subject pull_request, action closed; the runner confirms "merged"
export function workflowRunner(deps: { store: Store; forUser(githubId: number): Promise<ActingGateways>; now: () => number; log: Logger }): WorkerTask   // not an EventSink; runs as the rule creator (section 2.11, D34; R, critic 2 item 3, critic 3 item 1)
```

### 4.8 Web (apps/web)

```ts
// router.ts
export type Route =
  | { name: "home" }
  | { name: "owner"; owner: string }
  | { name: "project"; owner: string; number: number; view: "board" | "table" | "sprint" | "analytics" | "settings" }
  | { name: "repo"; owner: string; repo: string; tab: "overview" | "issues" | "pulls" | "discussions" | "milestones" | "labels" | "release" }
  | { name: "issue"; owner: string; repo: string; number: number }
  | { name: "pull"; owner: string; repo: string; number: number }
  | { name: "discussion"; owner: string; repo: string; number: number }
  | { name: "legacy-project"; projectId: string }
  | { name: "not-found"; path: string }
export function parseRoute(hash: string): Route
export function formatRoute(route: Route): string

// live.ts
export type LiveMessage = { kind: string; nodeId: string | null; projectNodeId: string | null; repositoryNodeId: string | null } | { kind: "reconnect" }
// Coalesces messages within one second; boards also poll every 120 seconds while visible (D32; R, critic 3 item 3).
export function useLiveInvalidation(scope: { kind: "project"; projectId: string } | { kind: "repo"; owner: string; repo: string }, onInvalidate: (m: LiveMessage) => void): { status: "connecting" | "live" | "offline" | "not-installed" }

// components (props)
export interface DialogProps { open: boolean; title: string; description?: ReactNode; onClose: () => void; children: ReactNode }
export interface ConfirmDialogProps { open: boolean; title: string; description: ReactNode; confirmLabel: string; tone?: "default" | "danger"; requireText?: string; busy?: boolean; error?: string | null; onConfirm: () => void | Promise<void>; onCancel: () => void }
export interface VisibilityWarningProps { visibility: "PUBLIC" | "PRIVATE" | "INTERNAL" | null; repository: string; action: string }   // renders the public warning only for PUBLIC
export interface LabelChipProps { name: string; color: string; onRemove?: () => void }
export interface AssigneePickerProps { label: string; value: Actor[]; onChange: (next: Actor[]) => void; search: (query: string) => Promise<Actor[]>; disabled?: boolean }
export interface LiveRegionProps { message: string | null; tone?: "status" | "alert" }

// api/client.ts
export class ApiError extends Error { constructor(public status: number, message: string, public body: { error?: string; reauth?: boolean; gate?: string } = {}) { super(message) } }
export function request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T>
export function path(template: string, params: Record<string, string | number>): string   // encodes each value
```

Domain api modules (each exports named functions; api/index.ts re-exports all of them):
- me.ts: me, logout
- projects.ts: listProjects, createProject, findProject, getProject, updateProject, createDraft, updateDraft, promote, setStatus, setField, clearField, setAssignees, assignMe, archiveItem, unarchiveItem, deleteItem, addItem, moveItem, createField, renameField, deleteField, members
- listProjects, addItem and createField live in api/projects-core.ts (WP-WEB-SHELL, Wave 1). projects.ts (WP-WEB-PROJECTS) re-exports them (R, critic 3 item 11).
- repos.ts: getRepo, listRepos, labels, createLabel, updateLabel, deleteLabel, milestones, createMilestone, updateMilestone, deleteMilestone, listIssues, getIssue, createIssue, updateIssue, setIssueAssignees, issueComments, addIssueComment, addSubIssue, removeSubIssue
- pulls.ts: listPulls, getPull, pullFiles, createPull, createChangelogPr, submitReview, addThread, replyThread, setThreadResolved, requestReviewers, setDraft, updateBranch, setPullState, mergePull, checks, releaseStatus, openReleasePr
- discussions.ts: categories, listDiscussions, getDiscussion, createDiscussion, commentDiscussion, voteDiscussionPoll, markAnswer, setDiscussionState, convertDiscussion
- planning.ts: planning, createIterationField, analytics
- chat.ts: listChatChannels, createChatChannel, deleteChatChannel
- automation.ts: listAutomations, createAutomation, updateAutomation, deleteAutomation, automationRuns

## 5. Routes and JSON schemas

### 5.0 Conventions

- All routes are under /api unless noted. Every body schema sets additionalProperties to false. Schemas are JSON Schema (draft 2020-12), written here in shorthand. Implementers expand them into Fastify route schemas.
- Shared fragments (apps/server/src/routes/api/shared.ts):
  - $owner: string, pattern ^[A-Za-z0-9][A-Za-z0-9-]{0,38}$
  - $repo: string, pattern ^[A-Za-z0-9._-]{1,100}$, and not "." or ".."
  - $node: string, length 1 to 100, pattern ^[A-Za-z0-9_=-]+$
  - $num: integer 1 to 2147483647
  - $title: string 1 to 256
  - $body: string up to 65536
  - $hex40: string, pattern ^[0-9a-f]{40}$
  - $color: string, pattern ^[0-9a-fA-F]{6}$
  - $ymd: string, pattern ^\d{4}-\d{2}-\d{2}$
  - $branch: string 1 to 200, pattern ^[A-Za-z0-9._/-]+$, and no ".."
  - $cursor: string up to 512
- Error body: {error: string} with optional gate (the failing gate id) and reauth (true when the person must sign in again). Status codes are in section 5.5.
- Every mutation requires Content-Type application/json, including body-less POSTs. A request whose Origin (or Sec-Fetch-Site) is not the app origin is refused with 403 (R, critic 2 item 19). The workflow.md "subdomain" basis for this is not in the file (unverified), but the check applies regardless. Routes that write are rate limited per user (section 2.5).
- visibilityConfirm (R, critic 2 item 8): a route that creates or changes content on a repository whose visibility is PUBLIC requires visibilityConfirm: "PUBLIC" in its body. The server re-reads repository.visibility, and a missing or different value returns 422. This covers issues, comments, reviews, threads, discussions, poll votes, labels, milestones, changelog and release PRs, merges, promotes and draft edits on public projects. Discord's confirm step uses the same check. VisibilityWarning treats null visibility as unknown and blocks confirm until it loads.
- Route ids: routes take :number and resolve it through get() before they call gateways with node ids (R, critic 3 item 27). Every route with :itemId verifies that the item belongs to the project in the path (assertItemInProject; R, critic 2 item 14).

### 5.1 Projects, owners, members, planning

| Method and path | Params and query | Body (JSON Schema shorthand) | Success | Notes |
| --- | --- | --- | --- | --- |
| GET /api/owners/:owner/projects | owner: $owner | none | 200 {projects, installed} | existing |
| POST /api/owners/:owner/projects | owner: $owner | {title: $title} | 201 ProjectSummary | existing |
| GET /api/owners/:owner/projects/:number | owner, number: $num | none | 200 ProjectSummary with owner | resolves owner and number to a node id |
| GET /api/owners/:owner/members | q: string up to 100, default ""; first: integer 1 to 50, default 25 | none | 200 {members: Actor[]} | org members, for suggestions; q filters client-side over up to 3 pages (no query argument, schema:22072-22086; R, critic 1 A7) |
| GET /api/projects/:id | id: $node; archived: enum exclude, include, only (default exclude) | none | 200 Project | |
| PATCH /api/projects/:id | id: $node | {title: $title, shortDescription: string up to 1024, readme: string up to 65536, closed: boolean}, minProperties 1 | 204 | updateProject; org projects only (D42) |
| POST /api/projects/:id/drafts | id: $node | {title: $title, body: $body} (body optional) | 201 ProjectItem | |
| PATCH /api/projects/:id/items/:itemId/draft | id, itemId: $node | {title: $title, body: $body}, minProperties 1 | 204 | |
| PUT /api/projects/:id/items/:itemId/assignees | id, itemId: $node | {assigneeIds: $node array up to 10, expectedAssigneeIds: $node array up to 10}, both required | 204; 409 on conflict | section 3.4 |
| POST /api/projects/:id/items/:itemId/assign-me | id, itemId: $node | none | 204 | checks the item belongs to the project |
| POST /api/projects/:id/items/:itemId/promote | id, itemId: $node | {repo: string, pattern ^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$} | 201 ProjectItem | existing; the repository node id is resolved first (schema:4906-4915); visibilityConfirm for PUBLIC (D37) |
| PUT /api/projects/:id/items/:itemId/status | id, itemId: $node | {fieldId: $node, optionId: $node} | 204 | existing |
| PUT /api/projects/:id/items/:itemId/fields/:fieldId | id, itemId, fieldId: $node | {value: object with exactly one of text (string up to 65536), number, date ($ymd), singleSelectOptionId ($node), multiSelectOptionIds ($node array up to 50), iterationId ($node)}; minProperties 1, maxProperties 1, additionalProperties false | 204 | existing route, extended with multiSelectOptionIds |
| DELETE /api/projects/:id/items/:itemId/fields/:fieldId | id, itemId, fieldId: $node | none | 204 | clears the value |
| POST /api/projects/:id/items/:itemId/archive | id, itemId: $node | none | 204 | |
| POST /api/projects/:id/items/:itemId/unarchive | id, itemId: $node | none | 204 | |
| DELETE /api/projects/:id/items/:itemId | id, itemId: $node | none | 204 | the UI requires ConfirmDialog |
| POST /api/projects/:id/items | id: $node | {contentId: $node} | 201 ProjectItem | adds an existing issue or PR |
| PUT /api/projects/:id/items/:itemId/position | id, itemId: $node | {afterItemId: $node or null} (key required) | 204 | |
| POST /api/projects/:id/fields | id: $node | oneOf: {name: string 1 to 50, dataType: TEXT, NUMBER or DATE}; {name, dataType: SINGLE_SELECT, options: array 1 to 50 of {name: string 1 to 50, color: enum GRAY, BLUE, GREEN, YELLOW, ORANGE, RED, PINK, PURPLE (verified in the snapshot, schema:26710-26733), description: string up to 100}}; {name, dataType: MULTI_SELECT, options as for SINGLE_SELECT} (R, critic 1 A3); {name, dataType: ITERATION, startDate: $ymd, durationDays: integer 1 to 90, count: integer 1 to 52}, where the gateway generates the iterations (R, critic 1 A1) | 201 ProjectField | |
| PATCH /api/projects/:id/fields/:fieldId | id, fieldId: $node | {name: string 1 to 50} | 204 | rename only (D21; field administration is section 3.4, R, critic 3 item 31) |
| DELETE /api/projects/:id/fields/:fieldId | id, fieldId: $node | none | 204 | the UI requires ConfirmDialog |
| GET /api/projects/:id/planning | id: $node; iterationFieldId, estimateFieldId: $node (estimate optional) | none | 200 IterationBucket[] | planning.ts |
| GET /api/projects/:id/analytics | id: $node; since, until: $ymd, until on or after since, window at most 366 days | none | 200 {throughput, cycleTime, wip} | planning.ts |

### 5.2 Repositories, labels, milestones

| Method and path | Params and query | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| GET /api/owners/:owner/repos | first: integer 1 to 100, default 50 | none | 200 RepoInfo[] | pages up to 2,000 repositories (R, critic 3 item 28) |
| GET /api/repos/:owner/:repo | owner: $owner, repo: $repo | none | 200 RepoInfo | visibility is included for the warnings |
| GET /api/repos/:owner/:repo/labels | first: integer 1 to 100 | none | 200 Label[] | |
| POST /api/repos/:owner/:repo/labels | | {name: string 1 to 50, color: $color, description: string up to 100} (description optional) | 201 Label | |
| PATCH /api/repos/:owner/:repo/labels/:labelId | labelId: $node | {name, color, description}, minProperties 1 | 204 | |
| DELETE /api/repos/:owner/:repo/labels/:labelId | labelId: $node | none | 204 | ConfirmDialog in the UI |
| GET /api/repos/:owner/:repo/milestones | state: enum open, closed, all (default open) | none | 200 MilestoneInfo[] | GraphQL read |
| POST /api/repos/:owner/:repo/milestones | | {title: $title, description: string up to 1000, dueOn: $ymd} (description and dueOn optional) | 201 MilestoneInfo | REST write; dueOn is sent as YYYY-MM-DDT00:00:00Z (VERIFY acceptance; R, critic 1 D10) |
| PATCH /api/repos/:owner/:repo/milestones/:number | number: $num | {title, description, dueOn: $ymd or null, state: enum open, closed}, minProperties 1 | 204 | REST write; null clears dueOn only if GitHub accepts it (VERIFY; R, critic 1 D10) |
| DELETE /api/repos/:owner/:repo/milestones/:number | number: $num | none | 204 | REST write; ConfirmDialog |

### 5.3 Issues

| Method and path | Params and query | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| GET /api/repos/:owner/:repo/issues | state: enum open, closed, all (default open); label: string up to 100 (sent as IssueFilters.labels, schema:14782); milestone: $num (sent as a String, schema:14795); assignee: string up to 39; cursor: $cursor | none | 200 Page of IssueSummary | |
| POST /api/repos/:owner/:repo/issues | | {title: $title, body: $body, labelIds: $node array up to 20, milestoneId: $node or null, assigneeIds: $node array up to 10, parentIssueNumber: $num} (only title required) | 201 IssueSummary | VisibilityWarning in the UI; 409 when hasIssuesEnabled is false (schema:33599) |
| GET /api/repos/:owner/:repo/issues/:number | number: $num | none | 200 IssueDetail | |
| PATCH /api/repos/:owner/:repo/issues/:number | number: $num | {title, body, state: enum OPEN, CLOSED, labelIds: $node array up to 20 (replaces the set), milestoneId: $node or null}, minProperties 1 | 204 | |
| PUT /api/repos/:owner/:repo/issues/:number/assignees | number: $num | {assigneeIds: $node array up to 10, expectedAssigneeIds: $node array up to 10}, both required | 204; 409 on conflict | |
| GET /api/repos/:owner/:repo/issues/:number/comments | first: integer 1 to 100 | none | 200 CommentInfo[] | |
| POST /api/repos/:owner/:repo/issues/:number/comments | number: $num | {body: string 1 to 65536} | 201 CommentInfo | VisibilityWarning |
| POST /api/repos/:owner/:repo/issues/:number/sub-issues | number: $num | {subIssueId: $node, replaceParent: boolean, default false} | 204 | |
| DELETE /api/repos/:owner/:repo/issues/:number/sub-issues/:subIssueId | number: $num; subIssueId: $node | none | 204 | |

### 5.4 Release gate configuration

Repositories opt in through the REPO_GATES environment variable: a JSON array of RepoGateConfig (section 4.1). Without an entry, a repository has no release tab and no staging actions. A malformed value stops boot. Without an entry, merges and PR creation into the default branch are refused with 422 "gate config missing" (default-deny; R, critic 2 item 7).

Example entry for potomac-hq (the required check names are the job names in .github/workflows/ci.yml, VERIFIED):

    {"repository":"Potomac-Solutions/potomac-hq","stagingBranch":"staging","mainBranch":"main",
     "requiredChecks":["Domain tests, nothing installed","Types, boundaries, unit and integration tests","End-to-end tests","Changelog gate","Container builds and starts"],
     "changelogFile":"CHANGELOG.md","versionFile":"package.json","dependabotExempt":true,"checkAppId":15368,"mainMergers":["<the login that merges staging into main>"],"denyWrites":["labels","milestones","branches","settings"],"denyAutomation":true}

The Deploy job is not a gate. It passes when secrets are unset (ci.yml:188-196, VERIFIED), so it is shown as a deploy status and never as a check.

Gate ids and rules (evaluateGates):
- base-allowed: the base is stagingBranch or mainBranch.
- release-head: when the base is mainBranch, the head must be stagingBranch and in the same repository (ci.yml:98-103, VERIFIED; isCrossRepository false and headRepository equal to the base, schema:27647, 27625; R, critic 2 item 5). ci.yml checks head_ref only, so a fork branch named staging passes there (owner fix outside this design).
- open and not-draft: state is OPEN and isDraft is false.
- mergeable: mergeable is not CONFLICTING. A CONFLICTING changelog PR is resolved by its author by rebasing on staging, and the gate blocks the merge until then (R, critic 3 item 67).
- merge-state: mergeStateStatus is CLEAN, HAS_HOOKS or UNSTABLE. BLOCKED, BEHIND, DIRTY, DRAFT and UNKNOWN refuse (schema:17100-17124; R, critic 1 A14).
- merge-method: the chosen method is one the repository allows (schema:33847, 34185, 34367; R, critic 1 A14).
- main-merger: when the base is mainBranch, the caller's login is in mainMergers (R, critic 2 item 6).
- cross-repo: a cross-repository PR fails when the base is mainBranch (R, critic 2 item 5).
- config: no entry refuses merges and PR creation into the default branch (default-deny; R, critic 2 item 7).
- checks: for each name in requiredChecks, at least one CHECK_RUN from checkAppId on headOid concluded SUCCESS (SKIPPED counts as SUCCESS), and no run with that name concluded FAILURE, NEUTRAL (VERIFY), CANCELLED, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE or STALE. STATUS items never satisfy a required name. A missing name fails the gate and is named in the message (R, critic 1 A13; critic 2 item 13; critic 3 item 19: the changelog gate also runs on the push to the same commit, where it is skipped).
- changelog: when the base is stagingBranch, changelogFile is set, and the change set includes it. Authors of dependabot[bot] are exempt when dependabotExempt is true (ci.yml:105-111, VERIFIED).
- release-version: when the base is mainBranch, the head's version section in CHANGELOG.md has entries and the Unreleased section is empty (check.mjs:22-29, VERIFIED).
- confirm: when the base is mainBranch, confirm equals the head version. The UI asks the person to type the version, and the server repeats the check.

Automation never merges. Merges into main are human actions only (potomac conventions.md:33-34, VERIFIED). Merges into main are web-only, and Discord refuses them (D38).

### 5.5 Error mapping (shared.ts)

| Condition | Status | Body |
| --- | --- | --- |
| Schema validation failure | 400 | {error} |
| NotFoundError | 404 | {error} |
| DiscussionsDisabledError (new in core; thrown when enabled is false) | 409 | {error: "Discussions are not enabled on this repository"} |
| AssigneeConflictError | 409 | {error} |
| GateFailedError | 422 | {error, gate} |
| ReauthRequired | 401 | {error, reauth: true} |
| Budget pause or per-user limiter | 429 | {error}, with Retry-After |
| GitHubRequestError 401 | 401 | {error, reauth: true} |
| GitHubRequestError 403 with retryAfterSec | 429 | {error}, with Retry-After |
| GitHubRequestError 403 otherwise | 403 | {error} |
| GitHubRequestError 404, 409, 422, 429 | same | {error} (GitHub's message, sanitized) |
| GitHubRequestError 405 (a merge GitHub cannot perform) | 422 | {error} (R, critic 1 A15) |
| Merge where the head moved (the pre-check, or the GraphQL message; VERIFY the text) | 409 | {error} (R, critic 1 A15) |
| GitHubRequestError other | 502 | {error: "GitHub is unavailable"} |
| GraphQL error type FORBIDDEN | 403 | {error} |
| GraphQL error type NOT_FOUND | 404 | {error} |
| Null node for a repository the user cannot read (R, critic 1 D3; a null node is also no access) | 404 | {error} |
| GraphQL error with remaining 0 (HTTP 200), or a secondary-limit message (200 or 403) | 429 | {error}, with Retry-After (R, critic 1 D6) |
| GraphQL timeout (502 or 504) | 502 | {error: "GitHub is unavailable"} (R, critic 1 D6) |
| Other GraphQL error | 422 | {error} (first message, sanitized) |
| Anything else | 500 | {error: "Internal error"}; the stack is logged and never returned |

The old handler that matched the word "title" in error messages is removed (map risk: api.ts:142).

### 5.6 Pull requests and releases

| Method and path | Params and query | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| GET /api/repos/:owner/:repo/pulls | state: enum open, closed, merged, all (default open); base: $branch; cursor: $cursor | none | 200 Page of PullSummary | |
| GET /api/repos/:owner/:repo/pulls/:number | number: $num | none | 200 PullDetail | |
| GET /api/repos/:owner/:repo/pulls/:number/files | page: integer 1 or more (default 1); perPage: integer 1 to 100 (default 100) | none | 200 PullFile[] | REST, with patch; at most 3,000 files (R, critic 1 D8) |
| POST /api/repos/:owner/:repo/pulls | | {title: $title, body: $body, baseRef: $branch, headRef: $branch, draft: boolean (default false)} | 201 PullSummary | when the base is mainBranch the head must be stagingBranch (422, gate release-head) |
| POST /api/repos/:owner/:repo/changelog-prs | | {title: $title, body: $body, line: string 1 to 300 with no CR or LF and no leading # or [ (the server builds the bullet; R, critic 2 item 22), branch: string, pattern ^(feat\|fix\|chore\|docs)/[a-z0-9][a-z0-9-]{0,59}$} | 201 PullSummary | base is stagingBranch; 404 without changelogFile; the branch uses refs/heads/ (R, critic 1 A5) |
| POST /api/repos/:owner/:repo/pulls/:number/reviews | number: $num | {event: enum APPROVE, REQUEST_CHANGES, COMMENT; body: string up to 65536}; body has at least one character unless event is APPROVE | 201 | submits the viewer's pending review when one exists; APPROVE is refused when the viewer authored the PR (schema:28185; R, critic 1 D1); COMMENT and REQUEST_CHANGES need a body (R, critic 1 D9) |
| POST /api/repos/:owner/:repo/pulls/:number/threads | number: $num | {path: string 1 to 512, line: integer 1 to 100000, side: enum LEFT, RIGHT, body: string 1 to 65536} | 201 | |
| POST /api/repos/:owner/:repo/pulls/:number/threads/:threadId/replies | threadId: $node | {body: string 1 to 65536} | 201 | |
| PUT /api/repos/:owner/:repo/pulls/:number/threads/:threadId/resolved | threadId: $node | {resolved: boolean} | 204 | |
| POST /api/repos/:owner/:repo/pulls/:number/review-requests | number: $num | {userIds: $node array 1 to 10} | 204 | union: true, so existing requests stay (schema:36512; R, critic 1 A11) |
| PUT /api/repos/:owner/:repo/pulls/:number/draft | number: $num | {draft: boolean} | 204 | |
| POST /api/repos/:owner/:repo/pulls/:number/update-branch | number: $num | {expectedHeadOid: $hex40} | 204 | refused when the base is main and the head is staging (R, critic 2 item 22); needs Contents on the head repository (R, critic 1 C1) |
| PUT /api/repos/:owner/:repo/pulls/:number/state | number: $num | {state: enum OPEN, CLOSED} | 204 | |
| POST /api/repos/:owner/:repo/pulls/:number/merge | number: $num | {method: enum MERGE, SQUASH, REBASE; expectedHeadOid: $hex40; confirm: string up to 40 (required when the base is mainBranch)} | 200 {merged: true, mergedAt} | evaluateGates first; 422 names the failing gate; 409 when the head moved (pre-check; R, critic 1 A15); the caller must be in mainMergers for main; visibilityConfirm when PUBLIC |
| GET /api/repos/:owner/:repo/checks | ref: $branch (default stagingBranch; R, critic 2 item 24c) | none | 200 CheckSummary | |
| GET /api/repos/:owner/:repo/release | none | none | 200 ReleaseStatus | 404 without a REPO_GATES entry |
| POST /api/repos/:owner/:repo/release-pr | none | {confirm: string up to 40} | 201 PullSummary | opens staging into main; confirm must equal the staging version (422, gate confirm); visibilityConfirm; release preparation is not owned (D35) |

Merge flow: read the detail; read the changed files (all pages, at most 3,000 files); evaluateGates with the version data; if any gate fails, return 422 with the first failing gate; otherwise call merge with expectedHeadOid. Merge never runs from automation.

### 5.7 Discussions

| Method and path | Params and query | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| GET /api/repos/:owner/:repo/discussion-categories | none | none | 200 Category[] | 409 when disabled |
| GET /api/repos/:owner/:repo/discussions | categoryId: $node; answered: boolean; state: enum open, closed, all (default open); cursor: $cursor | none | 200 Page of DiscussionSummary | |
| POST /api/repos/:owner/:repo/discussions | | {categoryId: $node, title: $title, body: string 1 to 65536} | 201 DiscussionSummary | VisibilityWarning |
| GET /api/repos/:owner/:repo/discussions/:number | number: $num | none | 200 DiscussionDetail | |
| POST /api/repos/:owner/:repo/discussions/:number/comments | number: $num | {body: string 1 to 65536, replyToId: $node (optional)} | 201 CommentInfo | VisibilityWarning |
| POST /api/repos/:owner/:repo/discussions/:number/poll-votes | number: $num | {pollOptionId: $node} | 204 | visibilityConfirm when PUBLIC (no un-vote route; R, critic 2 item 8) |
| POST /api/repos/:owner/:repo/discussions/:number/answer | number: $num | {commentId: $node} | 204 | |
| PUT /api/repos/:owner/:repo/discussions/:number/state | number: $num | {state: enum OPEN, CLOSED; reason: enum RESOLVED, OUTDATED, DUPLICATE (optional)} | 204 | |
| POST /api/repos/:owner/:repo/discussions/:number/convert | number: $num | {title: $title (optional), body: $body (optional), labelIds: $node array up to 20 (optional), closeDiscussion: boolean (default false)} | 201 {issue, linked: true} or 200 {issue, linked: true, existing: true} | createIssue, then addDiscussionComment, then the link in discussion_issue_links (no discussion-to-issue mutation exists; R, critic 1 D12) |

### 5.8 Automation

| Method and path | Params and query | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| GET /api/automations | projectId: $node | none | 200 AutomationRule[] | anyone who can read the project |
| POST /api/automations | | {projectId: $node, name: string 1 to 80, trigger: enum pull_request.opened, pull_request.merged, issue.closed, actions: array 1 to 5 of oneOf {type: "set_status", fieldId: $node, optionId: $node} or {type: "set_field", fieldId: $node, value: the FieldValueInput schema of section 5.1}} | 201 {id} | the caller must be able to read and write the project (403 otherwise); refused for a repository with denyAutomation (R, critic 2 item 14) |
| PATCH /api/automations/:id | id: string, pattern ^[A-Za-z0-9-]{8,64}$ | {enabled: boolean, name: string 1 to 80}, minProperties 1 | 204; 403 unless the caller created the rule | |
| DELETE /api/automations/:id | id as above | none | 204; 403 unless the caller created the rule | |
| GET /api/automations/:id/runs | id as above; limit: integer 1 to 50 (default 20) | none | 200 AutomationRun[] | the caller must be able to read the project (R, critic 2 item 14); error text is sanitised |

### 5.9 Chat, events, identity and webhooks

| Method and path | Params and query | Body | Success | Notes |
| --- | --- | --- | --- | --- |
| GET /api/chat/channels | projectId: $node | none | 200 [{id, platform, createdAt}] | the caller must be able to read the project |
| POST /api/chat/channels | | {platform: enum slack, teams; webhookUrl: string 1 to 2048 (validateWebhookUrl); projectId: $node} | 201 {id} | 403 when the caller cannot read the project |
| DELETE /api/chat/channels/:id | id: string, pattern ^[a-f0-9]{64}$ | none | 204 | the caller must be able to read and write the project; the creator is no longer required (R, critic 2 item 14) |
| GET /api/events | projectId: $node, or repo: string, pattern owner/name (exactly one) | none | 200 text/event-stream | 400 with neither or both; 404 when the caller cannot read the scope |
| GET /api/me | none | none | 200 {githubId, login} | |
| GET /auth/github/login | link: optional Discord link code | none | 302 | the code is redacted from logs |
| GET /auth/github/callback | code, state | none | 302 | the code is redacted from logs |
| POST /auth/logout | none | none | 204 | closes the caller's live streams and disables the caller's rules and schedules with a reason (R, critic 2 item 15) |
| POST /webhooks/github | headers: X-Hub-Signature-256, X-GitHub-Event, X-GitHub-Delivery | raw JSON | 202 {result: ignored, duplicate or queued}; 401 for a bad signature; 400 for missing headers or invalid JSON | |
| GET /healthz | none | none | 200 {ok: true} | |

## 6. Migrations and store changes

### 6.1 Migration files

Numbers 002 to 008 are assigned here. 009 to 019 are reserved. The outbox_jobs column list is closed: delivery_id, sink, kind, subject, action, owner_login, installation_id, node_id, project_node_id, content_node_id, repository_node_id, head_sha, status, attempts, next_attempt_at, locked_until, last_error and timestamps (R, critic 3 item 31). Sink values are live-feed, discord:<channelId>, chat:<id> and workflow (R, critic 3 item 21). The runner (packages/store/scripts/migrate.ts) already records each file in schema_migrations and runs it in a transaction.

002_outbox.sql

    ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS event_name TEXT;
    CREATE TABLE IF NOT EXISTS outbox_jobs (
      id BIGSERIAL PRIMARY KEY,
      delivery_id TEXT NOT NULL REFERENCES webhook_deliveries (delivery_id) ON DELETE CASCADE,
      sink TEXT NOT NULL,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      action TEXT NOT NULL,
      node_id TEXT,
      project_node_id TEXT,
      content_node_id TEXT,
      repository_node_id TEXT,
      owner_login TEXT,
      installation_id BIGINT,
      head_sha TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'dead')),
      attempts INT NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      locked_until TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (delivery_id, sink)
    );
    CREATE INDEX IF NOT EXISTS outbox_jobs_due ON outbox_jobs (status, next_attempt_at);
    CREATE TABLE IF NOT EXISTS sync_watermarks (
      scope TEXT PRIMARY KEY,
      cursor TEXT,
      last_reconciled_at TIMESTAMPTZ
    );

003_secrets_hashed.sql

    -- Session and link-code ids are now stored as SHA-256 of the raw value. Existing rows held raw ids,
    -- so they are removed; users sign in once more and unused Discord link codes expire.
    DELETE FROM sessions;
    DELETE FROM discord_link_codes;
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at);
    CREATE INDEX IF NOT EXISTS discord_link_codes_expires_at ON discord_link_codes (expires_at);

004_discord_repos_schedules.sql

    CREATE TABLE IF NOT EXISTS discord_channel_repos (
      channel_id TEXT NOT NULL,
      repository_full_name TEXT NOT NULL,
      repository_node_id TEXT NOT NULL,
      default_category_id TEXT,
      linked_by BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (channel_id, repository_full_name)
    );
    CREATE INDEX IF NOT EXISTS discord_channel_repos_repo ON discord_channel_repos (repository_node_id);
    CREATE TABLE IF NOT EXISTS discord_schedules (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('standup', 'report')),
      local_time TEXT NOT NULL CHECK (local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
      timezone TEXT NOT NULL,
      created_by BIGINT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT true,
      next_run_at TIMESTAMPTZ NOT NULL,
      last_run_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS discord_schedules_due ON discord_schedules (enabled, next_run_at);
    ALTER TABLE discord_channel_projects ADD COLUMN IF NOT EXISTS titles_disabled BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS failure_count INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS owner_notice_pending BOOLEAN NOT NULL DEFAULT false;

005_discussion_issue_links.sql

    CREATE TABLE IF NOT EXISTS discussion_issue_links (
      discussion_node_id TEXT PRIMARY KEY,
      issue_node_id TEXT NOT NULL UNIQUE,
      linked_by BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

006_automation.sql

    CREATE TABLE IF NOT EXISTS automation_rules (
      id TEXT PRIMARY KEY,
      owner_login TEXT NOT NULL,
      project_node_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT true,
      definition JSONB NOT NULL,
      created_by BIGINT NOT NULL,
      disabled_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS automation_rules_project ON automation_rules (project_node_id);
    CREATE INDEX IF NOT EXISTS automation_rules_owner ON automation_rules (owner_login);
    CREATE TABLE IF NOT EXISTS automation_runs (
      id BIGSERIAL PRIMARY KEY,
      rule_id TEXT NOT NULL REFERENCES automation_rules (id) ON DELETE CASCADE,
      delivery_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped_loop', 'skipped_rate', 'skipped_noop', 'paused_reauth')),
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS automation_runs_rule_node ON automation_runs (rule_id, node_id, created_at);
    CREATE INDEX IF NOT EXISTS automation_runs_created ON automation_runs (created_at);

007_chat_channels.sql

    CREATE TABLE IF NOT EXISTS chat_channel_projects (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL CHECK (platform IN ('slack', 'teams')),
      project_node_id TEXT NOT NULL,
      owner_login TEXT NOT NULL,
      installation_id BIGINT,
      webhook_url_sealed TEXT NOT NULL,
      linked_by BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS chat_channel_projects_project ON chat_channel_projects (project_node_id);
    ALTER TABLE chat_channel_projects ADD COLUMN IF NOT EXISTS titles_disabled BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS failure_count INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS owner_notice_pending BOOLEAN NOT NULL DEFAULT false;

008_installations.sql

    CREATE TABLE IF NOT EXISTS installations (
      installation_id BIGINT PRIMARY KEY,
      account_login TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'deleted')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

Existing tables are unchanged except for the additions above. discord_channel_projects keeps its columns.

### 6.2 Store behaviour

- enqueueEvent runs in one transaction. It inserts the webhook_deliveries row with ON CONFLICT DO NOTHING. Zero rows inserted means duplicate: roll back and return false. Otherwise insert one outbox_jobs row per sink, then commit and return true. The unique key (delivery_id, sink) makes the insert idempotent.
- claimJobs selects due pending jobs, and running jobs whose locked_until has passed, with FOR UPDATE SKIP LOCKED, sets status running, increments attempts, and sets locked_until to now plus the lease.
- completeJob sets done. failJob sets dead when the flag is set; otherwise it sets pending with next_attempt_at.
- MemoryStore has the same semantics in process. Its job list and deliveries map are bounded, and the bound is applied by the prune method.
- Both stores pass the same contract suite (packages/store/src/contract.ts). The Postgres run needs TEST_DATABASE_URL.
- Session and link-code lookups compare SHA-256 of the presented value with the stored hash.
- The pool gets an error listener that logs, so an idle-connection error does not crash the process.
- Postgres is required when NODE_ENV is production (R, critic 3 item 69).

### 6.3 Prune and retention

prune(now, ...) deletes, in this order:
1. Done outbox jobs older than doneJobDays (default 7).
2. Dead outbox jobs older than deadJobDays (default 30).
3. webhook_deliveries older than deliveryDays (default 14, set by DELIVERY_RETENTION_DAYS), but only when no pending or running job references the delivery. The 14-day default is a guess at GitHub's redelivery window, which was not verified (VERIFY). Pruning removes the dedupe key, so a redelivery after the retention is processed again. GitHub documents no retention period (R, critic 1 D7).
4. Expired sessions and expired link codes.
5. automation_runs older than runDays (default 30).
Prune runs hourly through the worker. It returns the counts, which are logged.

## 7. GitHub App permissions and events

Sources: GitHub's REST permission table for each endpoint (VERIFIED 2026-11-29 for merge, update-branch, reviews, requested reviewers, labels, milestones, commit statuses, check runs, deployments, members, org projects, refs and commits on a branch). GraphQL mutations use the same App permissions as the REST endpoint they correspond to (VERIFY per mutation during live checks).

### 7.1 Permissions

Marks: KEEP means already granted. CHANGE means the owner edits the App. NEW means the owner adds it. OPTIONAL marks a permission that can be dropped with its feature.

| Scope | Permission | Level | Mark | Justified by |
| --- | --- | --- | --- | --- |
| Repository | Metadata | Read | KEEP | required; repository names and visibility |
| Repository | Contents | Read and write | CHANGE (from Read) | merge (REST permission table: Contents write); changelog PRs (createRef and createCommitOnBranch: Contents write); reading CHANGELOG.md and package.json (read); update-branch needs Contents on the head repository (R, critic 1 C1) |
| Repository | Issues | Read and write | KEEP | issues, labels and milestones (REST table: Issues or Pull requests write); sub-issues; comments; promote; discussion conversion |
| Repository | Pull requests | Read and write | KEEP | PR queue and detail; reviews; review threads; review requests; draft toggle; update-branch (REST table: Pull requests write) |
| Repository | Discussions | Read and write | KEEP | discussions, comments, poll votes, answers, conversion |
| Repository | Checks | Read | NEW | check runs and suites in the PR checks and release views (REST table: Checks read) |
| Repository | Commit statuses | Read | NEW | legacy statuses in statusCheckRollup and the status event (REST table: Commit statuses read) |
| Repository | Deployments | Read | NEW, OPTIONAL (D5) | deploy status per environment (REST table: Deployments read) |
| Organization | Projects | Read and write | KEEP | Projects V2 boards, items and fields; organisation-level only, so user-owned boards are unsupported (D42, ADR 0002) |
| Organization | Members | Read | KEEP | assignee suggestions (REST table: Members read) |

Not requested: Administration (branch protection is read from REPO_GATES instead of GitHub, D2); Actions and Workflows (no workflow run data, and no writes under .github/workflows); Organization issue fields (D21); Account permissions.

Owner actions, in order:
1. Decide D4 and D5 first. 1a. Install on selected repositories rather than all organisation repositories, and narrow the existing all-repository access (R, critic 2 installation scope; critic 3 item 5b; map).
2. In the App settings, change Contents to Read and write. Add Checks (Read), Commit statuses (Read), and Deployments (Read) if D5 is kept.
3. Accept the new permissions on the installation. GitHub asks the installation owner to approve a permission change.
4. Subscribe to the events in section 7.2, then save.
5. For Discord: scopes bot and applications.commands; bot permissions Send Messages, View Channels and Embed Links.

### 7.2 Events

Subscribe the App to exactly the events below. doc-events.test.ts compares this list with HANDLED_EVENTS. Discussion, discussion_comment, projects_v2 and projects_v2_item are public preview events and may change (R, critic 1 B4, B5, D14). projects_v2 events are organisation-scoped. GitHub does not redeliver failed deliveries automatically, and the reconcile task redelivers them (D33). Receivers answer within 10 seconds (R, critic 1 D7).

| Event | Actions (VERIFIED unless marked) | Status | Feature | Permission needed |
| --- | --- | --- | --- | --- |
| projects_v2_item | archived, converted, created, deleted, edited, reordered, restored (VERIFIED; public preview; organisation-scoped payload, R, critic 1 B4) | KEEP | board, notices | Projects |
| issues | existing actions | KEEP | issue views, notices | Issues |
| pull_request | existing actions | KEEP | PR queue, notices | Pull requests |
| pull_request_review | existing actions | KEEP | review state | Pull requests |
| discussion | answered, category_changed, closed, created, deleted, edited, labeled, locked, pinned, reopened, transferred, unanswered, unlabeled, unlocked, unpinned (VERIFIED) | KEEP | discussions | Discussions |
| discussion_comment | created, deleted, edited (VERIFIED) | KEEP | discussions | Discussions |
| projects_v2 | closed, created, deleted, edited, reopened (VERIFIED) | NEW | project settings refresh | Projects |
| label | archived, created, deleted, edited, unarchived (VERIFIED) | NEW | label lists | Metadata (R, critic 1 B3) |
| milestone | closed, created, deleted, edited, opened (VERIFIED) | NEW | milestone lists | Issues or Pull requests read (R, critic 1 B7) |
| sub_issues | sub_issue_added, sub_issue_removed, parent_issue_added, parent_issue_removed (VERIFIED; payload keys sub_issue_id, sub_issue, sub_issue_repo, parent_issue_id, parent_issue, parent_issue_repo, per the critic's fetch, LV3 to confirm; R, critic 1 B7) | NEW | epic progress | Issues read |
| pull_request_review_comment | created, deleted, edited (VERIFIED) | NEW | review workspace | Pull requests |
| pull_request_review_thread | resolved, unresolved (VERIFIED) | NEW | review workspace | Pull requests |
| check_run | completed, created (requested_action and rerequested dropped: they need Checks write; R, critic 1 B2) | NEW | CI status | Checks read |
| check_suite | completed (requested and rerequested dropped; R, critic 1 B2) | NEW | CI status | Checks read |
| status | no action field; keys sha, state, context (R, critic 1 B1) | NEW | legacy statuses | Commit statuses read |
| deployment_status | not subscribed (D39): no action values are documented, and inactive states emit no event (R, critic 1 B6) | NOT SUBSCRIBED | deploy status is read on demand and reconciled | Deployments read |
| push | no action field; keys after, ref, head_commit, created, deleted, forced (R, critic 1 B1) | NEW | release view refresh (staging and main movement) | Contents |
| release | created, deleted, edited, prereleased, published, released, unpublished (VERIFIED) | NEW | release view | Contents |
| installation | created, deleted, new_permissions_accepted, suspend, unsuspend (VERIFIED; R, critic 1 B7) | NEW | lifecycle (section 3.2) | none (all Apps receive it) |
| installation_repositories | added, removed (VERIFIED; keys repositories_added and repositories_removed; R, critic 1 B7) | NEW | lifecycle | none |

Not subscribed, with reasons: issue_comment (no feature needs it; comments are fetched when an issue is opened); workflow_run (needs Actions, which is not requested); deployment and deployment_status (D39); discussion poll votes (no event exists, VERIFIED against the catalog excerpt, D14).

Payload fields used by normalize.ts (JobEvent): node_id of the changed object, project_node_id and content_node_id for project items, repository.node_id, installation.id, head_sha for check_run and check_suite, sha for status, and after for push (not head_sha; R, critic 1 B1). ref is not stored. Fields marked VERIFY must be checked against a recorded redelivery before the normalizer depends on them.

## 8. Security and privacy rules applied

| # | Rule | Where it is enforced | Map item closed |
| --- | --- | --- | --- |
| 1 | Repository events reach a live feed only for users with read access (viewerPermission not null), re-checked every 5 minutes; streams close on logout and on failed re-check | live-feed.ts, access.ts | owner-wide feed leak |
| 2 | Project item invalidations carry no node id, and reach a subscriber only when the content is readable as that subscriber (5-minute cache) | live-feed.ts, access.ts | node ids and timing of unreadable items (R, critic 2 item 2) |
| 3 | Discord and chat output (titles, counts, activity) only for PUBLIC repositories, read as the linking person; private repositories produce nothing; no output after the linker loses access | notifier.ts, sink.ts, reconcile | installation-token title leak; notifier titles (D31, R) |
| 4 | Job rows hold ids, kind, subject, action, installation id and owner login. No titles, bodies, URLs, actor logins or repository names are stored or sent to sinks | normalize.ts, store | job payload policy (R, critic 2 item 24a) |
| 5 | Sinks never write to GitHub. Automation runs as a workflow, not a sink (ADR 0011, D34). Discord buttons and chat actions are interface actions that act as the person (ADR 0003) | packages/discord, packages/chat, workflow task | sink write-back (ADR 0004) |
| 6 | Any public content (issue, PR, comment, review, discussion, label, milestone, changelog PR) shows VisibilityWarning and needs a confirmation first. Visibility comes from repository.visibility, and the server checks visibilityConfirm against it (422 on mismatch; R, critic 2 item 8) | web components, Discord confirmations | public content (potomac-hq is public) |
| 7 | Merges and releases: gates evaluated on the server; merge into main only from stagingBranch; typed version confirmation; expectedHeadOid; no automation merges; no auto-merge API exposed; main merges only for mainMergers; Discord refuses main (R, critic 2 item 6) | pulls routes, gates.ts | unreviewed releases (potomac rules) |
| 8 | /project use needs the Manage Channels permission of the invoker, and a readable project for the linked person. /standup, /report, /project use and channel removal need Manage Channels too (R, critic 2 item 14). Commands state the requirement in their description | interactions.ts, register.ts | /project use permission (map) |
| 9 | Mapping setters must be able to read the project; every send re-checks the linker's read (5-minute cache); the reconcile task flags mappings whose linker lost access (R) | channels.ts, reconcile task | notifier access check (map) |
| 10 | Logs drop query strings for /auth/github/callback and /auth/github/login, drop cookie and authorization headers, and never log link codes or OAuth codes | logging.ts | log redaction (map) |
| 11 | Session ids and link codes are stored as SHA-256; chat webhook URLs and OAuth tokens are sealed with versioned AES-256-GCM | store, crypto.ts | hashed session ids (map) |
| 12 | Webhook signature is checked on raw bytes first, then the event is recorded and queued before any sink runs | routes/webhooks.ts, processor.ts | sinks inside the request (map) |
| 13 | Installation identities are read-only by construction (guardReadOnly) | core graphql.ts, gateways.ts | missing runtime guard (map) |
| 14 | Every route body is validated by JSON Schema with additionalProperties false; GitHub identifiers are validated by pattern; every :itemId route checks that the item belongs to the path project (assertItemInProject) and that the caller can read the project (R, critic 2 item 14) | shared.ts, route modules | unvalidated paths (map) |
| 15 | Rate limits: 80 percent of 5,000 points an hour per installation and per user; secondary limits pause the principal; per-user mutation limit of 60 a minute; hourly content budget of 500; per-user read limit of 120 a minute (R, critic 1 D4-D5; critic 3 item 49) | budget.ts, ratelimit.ts | rate budgeting (map) |
| 16 | Errors never return stacks or raw GitHub bodies beyond a sanitized message; unknown errors return "Internal error" | shared.ts | error leakage (map) |
| 17 | Every mutation requires application/json and an app Origin (or Sec-Fetch-Site same-origin); SameSite=Lax cookies; no mutation uses GET | Fastify parser, origin check, cookie options | cross-site posts (map; R, critic 2 item 19) |
| 18 | Discord custom ids carry node ids only, no secrets. Each operation re-reads the target as the clicking person. Drafts are in process with a 10-minute TTL | custom-id.ts, draft-store.ts | button trust |
| 19 | Workflows (ADR 0011, not sinks) run as the rule creator; edits and deletes require the creator; and no trigger is a project item event, so a rule cannot trigger itself | automation engine | loop risk (ADR 0004) |
| 20 | Live feed and Discord lines never name the actor (D8) | notifier.ts | actor exposure |
| 21 | Token rotation: TOKEN_ENCRYPTION_KEY_PREVIOUS is tried on open; new seals use the current key | crypto.ts | key rotation (map) |
| 22 | Every :itemId route (promote, assign-me, archive, unarchive, delete, and the rest) verifies that the item belongs to the path project | routes/api/shared.ts, projects.ts | path ignored (map; R, critic 2 item 14) |
| 23 | Rendered public text passes a sanitiser: no raw HTML, no javascript: or data: links, links rel="noopener noreferrer", and a CSP ships | web markdown component, server headers | hostile bodies (R, critic 2 item 9) |
| 24 | Discord posts set allowed_mentions to parse nothing; Slack control tokens and Teams markdown are escaped | notifier, chat format | mention pings (R, critic 2 item 17) |
| 25 | Secrets never reach last_error, logs or a reply: errors map to fixed text with the status code | sink, shared.ts, logging.ts | secret leakage (R, critic 2 item 16) |
| 26 | Context-menu quotes are the clicker's own messages, or the author's words are acknowledged as public; channels mapped to a non-public repository are refused | discord actions | third-party content (R, critic 2 item 18) |
| 27 | Cross-repository PRs fail release-head (isCrossRepository, headRepository) | gates.ts | fork branch named staging (R, critic 2 item 5) |
| 28 | A missing or malformed REPO_GATES entry refuses merges and PR creation into the default branch (default-deny) | config, gates | fail-open config (R, critic 2 item 7) |
| 29 | potomac-hq is never written by automation (denyAutomation and the deny list) and label, milestone, branch and settings writes are denied by denyWrites | workflow task, gates | automated writes (R, critic 2 items 4 and 20) |
| 30 | Logout and /unlink disable the person's rules and schedules with a reason and delete the sealed token when no session or rule needs it | auth, discord, store | acting after logout (R, critic 2 item 15) |

## 9. Decisions the owner may reverse

Each decision gives the choice, the reason in one line, and the cost of reversal.

- D1. HQ's internal tasks are not linked to GitHub. open.project works on potomac-hq's GitHub: issues, PRs, CI, releases, deploy status and boards. Reason: conventions.md:65 says an unmade decision is asked, and ADR 0007 and 0021 keep tasks in HQ. Reversal: a new work package and an ADR.
- D2. Release behaviour for a repository comes from REPO_GATES configuration, not from names in code. Reason: keeps the app general and puts potomac names only in the environment. Reversal: none needed.
- D3. Release PRs (staging into main) can be opened from the app. Merging needs a typed version confirmation and is never automated. Reason: production deploys need human approval. Reversal: remove the merge route.
- D4. Contents is requested as Read and write, for merges and changelog PRs. Reason: GitHub's REST table requires Contents write for merge and for creating refs and commits. Reversal: drop the merge and changelog PR features and merge in GitHub's UI instead.
- D5. Deployments read is requested for deploy status. Reason: the release view needs deploy state per environment. Reversal: drop the deploy panel. deployment_status is not subscribed (D39).
- D6. Analytics derive from current GitHub state. No history is stored and there is no burndown. Reason: ADR 0001 forbids a data store, and burndown needs daily snapshots. Reversal: an ADR amendment that allows daily count snapshots.
- D7. Reconciliation sends invalidations and re-reads. It does not diff snapshots. Reason: a snapshot would copy GitHub data (ADR 0001). Reversal: a disposable item-id cache, which ADR 0001 allows if invalidated by webhooks.
- D8. Sinks receive ids and kind only. Discord project lines say "Someone" and do not name the actor. Reason: the map's job-row rule, and no login stored in the queue. Reversal: store the actor login in job rows, which adds personal data to the queue.
- D9. Titles, counts and activity for Discord and chat come from a read made as the linking person, and only for PUBLIC repositories (D31). GitHub's REDACTED result removes titles. Reason: GitHub makes the access decision, and the public-only rule closes the channel-audience gap (critic 2 item 1). This amends ADR 0002 line 17 and ADR 0003 lines 19 and 26, which allowed installation reads and link-free notifications (R, critic 3 item 34). Reversal: an owner decision with a per-channel audience attestation, recorded in ADR 0007.
- D10. Live feed: project item invalidations go only to subscribers who can read the content, with no node id. Repository events require read access (section 2.3). Reason: amends ADR 0004 section 3 so the feed does not leak node ids or timing of unreadable items (R, critic 2 item 2). Reversal: not recommended.
- D11. A single replica is assumed for the live feed, the drafts store, and the rate budgets. Reason: the deployment is one Railway service. Reversal: LISTEN and NOTIFY for the feed, and a Postgres budget table.
- D12. Sessions and link codes are hashed, and existing ones are removed once by migration 003. Reason: raw session ids are readable in the database (map risk). Reversal: none recommended.
- D13. Converting a discussion to an issue leaves the discussion open unless closeDiscussion is set. Reason: closing a decided discussion silently is surprising. Reversal: change the default.
- D14. Poll votes are read on demand, because no webhook exists for votes. The viewer's own vote refreshes the view. A vote on a public repository needs a confirm, because there is no un-vote route (R, critic 2 item 8). Reason: GitHub sends no vote event. Reversal: none.
- D15. Milestones are written through REST as the person, because no GraphQL milestone mutation exists (VERIFIED). Reason: the only write path. Reversal: none.
- D16. Labels are repository-scoped, as GitHub requires. Reason: createLabel takes a repository id. Reversal: none.
- D17. Assignee suggestions come from org members, filtered by the server, because membersWithRole has no query argument (schema:22072-22086; R, critic 1 A7). Repository suggestions use assignableUsers(query:) for issues. Reason: drafts have no repository. Reversal: repository assignable users wherever a repository is chosen.
- D18. **Reversed (2026-12, ADR 0013):** Slack and Teams commands act as a person linked by a one-time code made in the web app. Originally: chat is outbound only. The Slack signature verifier is built but no inbound route is registered. Reason: inbound commands need a chat-to-GitHub identity link. Reversal: build the link flow and register the route.
- D19. Workflows (not sinks, D34) have three triggers, two actions, the creator's token, and a loop guard from scope and from (rule, node). Reason: ADR 0004 section 2 forbids sinks from writing, and ADR 0011 records the workflow concept (R, critic 2 item 3; critic 3 item 1). Reversal: more triggers, each with its own guard.
- D20. deleteProjectV2 is not exposed. Item deletion is available behind a confirmation. Reason: a deleted board has no in-app undo. Reversal: add the route with a typed name confirmation.
- D21. **Partly reversed (2026-12):** a select field's options can be edited after creation, removals named and confirmed (field-edit.ts). Org issue fields stay unsupported. Originally: custom fields are project fields only. Org issue fields are unsupported. Field creation and rename only: options cannot be edited, and built-in field types cannot be renamed or deleted. Reason: no option mutation is in this design (R, critic 3 items 16 and 32). Reversal: a work package for option editing and for issue fields.
- D22. Standups and reports use the schedule creator's token and include only PUBLIC repositories; private repositories are omitted from channel output (D31). A schedule whose creator loses the link is disabled with a reason. Reason: the privacy rule. Reversal: an owner decision under D31.
- D23. Discussions stay disabled on potomac-hq. Discussion features are built and verified on a test repository. Reason: the brief and the map record Discussions as disabled on a public repository. Reversal: owner enables Discussions and runs the live checks on potomac-hq.
- D24. The app does not create or edit labels or milestones on potomac-hq by default. REPO_GATES denyWrites denies those writes for potomac-hq (D40), and the app may still create changelog and release PRs. Reason: conventions say versions live in CHANGELOG and tags (map). Reversal: change the denyWrites list.
- D25. No bearer or API-key auth, and HQ does not call open.project. Reason: no caller exists. Reversal: a service-auth work package before any HQ integration that calls the API.
- D26. Cycle time starts when the item joined the board (createdAt on the item), not at the first status change. Reason: no history is stored (D6). Reversal: D6.
- D27. Drafts and draft tokens are held in process for 10 minutes. Reason: single replica (D11). Reversal: store them in Postgres with the same TTL.
- D28. Changelog PR branches must start with feat, fix, chore or docs. Reason: conventions.md:11. Reversal: change the pattern in the route schema.
- D29. The reconcile interval is 6 hours, and the retention defaults are in section 6.3. Reason: operational defaults. Reversal: environment variables.
- D30. The Discord notifier posts PR notices for mapped repositories only, and only for PUBLIC repositories (D31); check_suite notices only for release branches, off by default. Reason: avoids noise in unrelated channels. Reversal: change the configuration.
- D31. Channel audience. Discord and chat show titles, counts and activity only for PUBLIC repositories, read as the linking person. Private repositories produce no output, not even generic text. Each send re-checks the linker's read of the project (5-minute cache). Reason: channel members may not be able to read a private repository (owner rule; ADR 0004 section 4; R, critic 2 item 1, critic 3 item 2). Reversal: owner decision with a per-channel audience attestation (ADR 0007).
- D32. Board freshness. A board polls every 120 seconds while visible, coalesced with invalidations. Issue and PR events are not forwarded to project subscribers. Reason: forwarding would reveal the timing of private-repository activity (R, critic 2 item 2; critic 3 item 3). Reversal: forwarding for PUBLIC repositories only.
- D33. Reconciliation scope. The reconcile task re-reads boards, re-checks mappings, and redelivers GitHub-failed deliveries through the App's delivery API (App JWT; endpoint names VERIFY). Deliveries that GitHub never recorded as failed are not recovered, and docs/operations.md says so. Reason: the only recovery path GitHub documents (critic 3 item 4). Reversal: none; the gap is documented.
- D34. Automation actor. Workflows are not sinks (ADR 0011). They act as the rule creator and are guarded by trigger scope and a (rule, node) repeat guard. They refuse denyAutomation repositories and potomac-hq. Reason: ADR 0004 section 2 forbids sink writes (R, critic 2 item 3; critic 3 item 1). Reversal: an ADR 0004 amendment (not recommended).
- D35. Release preparation is not owned. release:prepare (npm version, package.json and both package-lock.json version fields) stays a local step (conventions.md:29-31; map). Reason: the app does not run npm in this design (critic 3 item 33). Reversal: a createCommitOnBranch that replicates prepare.mjs, in a later package.
- D36. Status. The project's single-select Status field stays the board's column field (CONTEXT.md:23), and its field id is held as app config per project. Native issue states are not mapped to columns. Reason: one column model (critic 3 item 38). Reversal: a native-state mapping in a later package.
- D37. Promote. A draft may be promoted to a repository the user can write to. VisibilityWarning shows the draft title and body, which become public for a PUBLIC repository, and visibilityConfirm is required. Reason: promotion is a public write (rule 6; critic 3 item 37). Reversal: a repository allowlist in configuration.
- D38. Discord merges into main are refused. Merges into main are web-only, with a typed version and mainMergers. Reason: Discord cannot supply the typed version (critic 3 item 57). Reversal: a Discord modal with the typed version.
- D39. deployment_status is not subscribed. Deploy status is read on demand through Repository.deployments and reconciled. Reason: no action values are documented, and inactive states emit no event (critic 1 B6). Reversal: subscribe after LV3 records real payloads.
- D40. REPO_GATES denyWrites. For potomac-hq the app denies label, milestone, branch and settings writes. Changelog and release PRs stay allowed. Reason: D24 and the owner's repository policy (critic 2 item 20). Reversal: a configuration change.
- D41. User-token expiry stays on, as GitHub's default. Refresh is serialized per user (UserTokens), and a failed refresh is ReauthRequired. Reason: GitHub expires user tokens after eight hours and rotates refresh tokens (critic 1 D2). Reversal: disable expiration in the App settings, which removes the refresh path.
- D42. Projects V2 is organisation-only. A user-owned project returns 422 "not supported on user accounts". Reason: ADR 0002 lines 26-27 (critic 1 C2). Reversal: none in this round.
- D43. Chat channel ids are SHA-256 over projectNodeId, platform and URL. Reason: the same URL on two projects must not collide (critic 2 item 14). Reversal: none.
- D44. No DOM test setup and no automated accessibility check in CI in this round. Manual checks (section 3.3) and LV11 cover them. Reason: scope; no package has jsdom or testing-library (map web gap; critic 3 items 43 and 44). Reversal: add jsdom and an axe step. Reversal note (ADR 0012 addendum): reversed in part. DOM tests (jsdom and @testing-library/react, in `*.dom.test.tsx` files) and an axe-core check are built in apps/web and run under `npm test`. LV11, the manual pass, still applies.
- D45. **Reversed (2026-12):** a published release reaches the channels that track its repository, under the pull request notice rules. Originally: release notices to Discord are deferred. sinksFor has no release subject, and the release view covers the need (critic 3 item 53). Reversal: add a release sink after the release view ships.
- D46. **Reversed (2026-12):** pull requests take labels and a milestone through updatePullRequest, from the pull request page; board cards stay read-only. Originally: labels and milestones on pull requests are read-only on cards. Writes are deferred, because the GitHub mutations for pull requests are not verified in this design (critic 3 item 55). Reversal: a PR label and milestone route after verification.
- D47. **Reversed (2026-12):** the iterations not yet completed can be edited, added and removed; completed ones are sent back unchanged. Originally: iteration configuration updates (adding or removing iterations on an existing field) are deferred. Creation is in section 3.8 (critic 3 item 56). Reversal: a planning route.
- D48. Project visibility. When the project is public (ProjectV2 public field, VERIFY), draft creation and item edits show VisibilityWarning (critic 3 item 60). Reversal: remove the warning if the field does not apply.
- D49. Installation scope. The App is installed on selected repositories, not the whole organisation, and existing all-repository access is narrowed (critic 2 installation scope; critic 3 item 5b; map). Reversal: all repositories, with the D31 rules still in force.
- D50. Trackers are adapters. Jira and Linear are native adapters; any other tool connects through the generic bridge (provider `bridge`). Reason: one contract for every tracker (ADR 0012). Reversal: none needed; a new native tracker adds an adapter, a provider value and a migration.
- D51. A tracker link holds ids, keys, the ticket's web address and settings, never ticket content. Ticket content crosses once, at creation. The bridge handles content in the request and stores none. Reason: the database stays operational state (ADR 0001, ADR 0009). Reversal: an ADR amendment.
- D52. Creation acts as the GitHub person linked to the ticket's creator. Jira and Linear accounts are linked by an OAuth sign-in to the tracker in the same browser; the bridge links with a 15-minute code in a comment that the ticket's readers can see. Reason: the tracker proves the account and GitHub stays the authority (ADR 0003). Reversal: none recommended.
- D53. A ticket whose creator is not linked is kept as ids for seven days (Jira and Linear) and created on linking. The bridge keeps nothing. Reason: a ticket can be raised before its creator links. Reversal: change the retention in the prune task.
- D54. Status flows from a tracker to GitHub only for routes with `syncStatus`, as the linked person, on a board item, and never under `denyAutomation` or on a PUBLIC board without `allowPublic`. Reason: the write acts as the person and respects the gates (ADR 0003). Reversal: remove the flag from the route.
- D55. PUBLIC repositories and boards need `allowPublic` on the route, for creation and for status writes. Reason: a public write is an explicit choice (privacy rule 6). Reversal: change the route default.
- D56. `REPO_GATES` `denyAutomation` refuses tracker-created work and tracker status writes on that repository. Draft routes are not gated, because a draft belongs to a project. The tracker has no built-in refusal by name: for `potomac-hq`, a tracker write is refused only when its `REPO_GATES` entry sets `denyAutomation`, unlike the workflow code. Reason: the repository's own gate decides (ADR 0008). Reversal: a configuration change.
- D57. Routes are default-deny. `TRACKER_ROUTES` is validated at boot, no route means no write, and a removed route stops its links' writes. Reason: no ticket writes GitHub through an unchecked route. Reversal: none recommended.
- D58. Status has three categories: todo, in progress and done. GitHub Status names map by pattern; Jira and Linear map by their own category. A Jira transition that needs screen fields is skipped. Reason: no per-board configuration beyond the route. Reversal: a mapping setting.
- D59. Outbound sync moves the tracker's status, and adds a comment on close, answer or reopen (not for drafts). Nothing else syncs, and pull requests do not sync, because no pull request event reaches the tracker sink. The sink never writes to GitHub. Reason: a small fixed set of writes to the tracker (ADR 0004). Reversal: more events, each with its own guard.
- D60. Webhooks are authenticated by their own secrets: Jira's HMAC or its shared token, Linear's HMAC within a five-minute window, and the bridge's HMAC. These are not API auth, and D25 still holds. Reason: the tracker or the tool signs the request, not a user. Reversal: none.
- D61. Delivery is at least once, and creation is idempotent by ticket. A reservation stops a quick or concurrent retry. Known gap: a lost creation response, or a crash after the GitHub write, can create a second item. Reason: at-least-once delivery (ADR 0005). Reversal: none; the gap is documented.
- D62. Owner notices: the person who linked a Discord or chat channel is told when it is unmapped, or when its titles go off. Notices are dismissible, hold ids and kinds only, and are shown to that person only. Reason: the linker is the person who can act on the channel. Reversal: none needed.
- D63. Markdown in issue, pull request and discussion bodies is a safe subset: no raw HTML, no images loaded, http, https and mailto links only, and character references decoded in text only. Reason: GitHub prose must not run script or load content (privacy rule 23). Reversal: a reviewed change to the sanitiser.
- D64. Deployment is a Docker image on Railway, declared with Railway Infrastructure as Code (`.railway/railway.ts`), not the deprecated `railway.json`. One web service, one Postgres, migrations as the pre-deploy step, one replica (D11), and every secret `preserve()`d so none is in the repository. Reason: the owner chose Railway (2026-12-07); Railway no longer accepts config-as-code files for new services. Reversal: the image runs on any container host.
- D65. A NEUTRAL check conclusion passes the gates, as SUCCESS and SKIPPED do. Reason: GitHub's documentation counts success, skipped and neutral as passing for required checks, and the gates mirror GitHub's merge rule rather than add to it. Reversal: a per-repository REPO_GATES option.
- D66. Live verification of GitHub behaviour runs from `npm run live-check` against a sandbox, never against potomac-hq or a repository with REPO_GATES write denials, and every write is undone. Reason: this environment has no GraphQL access, and the owner runs the checks with a sandbox token. Reversal: none.
- D67. VERIFY items that GitHub's or Microsoft's documentation, or the vendored schema's own descriptions, settle are marked settled in the code with the source named; the rest stay VERIFY and are listed under LV14 in docs/operations.md. Reason: honest labels (section 1). Reversal: a live run that disagrees with the documentation wins.

## 10. Sequencing and integration points

### 10.1 Wave 0: contracts (split into 0a and 0b; R, critic 3 items 6 to 15)

Baseline first: one commit of the current working tree (the 18 files that git status lists) before Wave 0 starts (critic 3 item 7).

Wave 0a (integrator A: core, store, sync, server): every core, store, sync and server-port export in section 4; shared.ts fragments, error signatures and assertItemInProject; testing exports (packages/core/src/testing.ts with fakeGql, fakeRest and createFakeGateways; apps/server/src/testing/fake-github.ts with createFakeGitHubPort); the register functions declared for discord, chat and automation (critic 3 items 13 and 15); and the root package.json and package-lock.json edits, which only 0a makes. packages/core/scripts and packages/core/schema belong to CORE-1, and packages/store/scripts/migrate.ts belongs to PLAT-STORE. No root edit is needed for packages/chat or packages/automation, because the root workspaces "packages/*" and the tsconfig include "packages/*/src" already cover them (verified; critic 3 item 8).

Wave 0b (integrator B: web, Discord, chat and automation): the web stubs and tab mount points (RepoPage renders PullsTab, ReleaseTab and DiscussionsTab; ProjectPage renders Sprint and Analytics; critic 3 item 10), the packages/chat and packages/automation package.json and index stubs, the Discord stubs, and api/projects.ts stubs for every export (critic 3 item 11).

The bullets below list what both integrators create together.

- Create every module and export in section 4 with exact types and stub bodies that throw "not implemented".
- Move apps/server/src/routes/api.ts to routes/api/index.ts and routes/api/projects.ts with no behaviour change. Create stub plugin modules for me, events, shared, repos, issues, pulls, discussions, planning, chat and automation.
- Create packages/chat and packages/automation (package.json and index.ts stubs). Create the core stub modules and the documents.ts barrel. Create packages/discord/src/interactions.ts, custom-id.ts and draft-store.ts stubs.
- Web: delete apps/web/src/api.ts; create api/index.ts and the domain stubs; create router.ts with parseRoute and formatRoute stubs; create page stubs (pages/Home.tsx, pages/project/ProjectPage.tsx, pages/repo/RepoPage.tsx, pages/repo/IssuePage.tsx, pages/pulls/PullPage.tsx, pages/discussions/DiscussionPage.tsx); App.tsx imports them; create the live.ts and component stubs.
- Exit: npm run typecheck and npm test pass, and the existing tests still pass.

### 10.2 Wave 1 (parallel)

WP-CORE, WP-PLATFORM, WP-WEB-SHELL, WP-DISCORD (the adapter split, the router, the custom-id codec and the existing commands only), WP-DOCS (drafts). CORE-1 merges before PLAT-SERVER and CHAT, because the live feed and the budget need access.ts and budget.ts (R, critic 3 item 12). WP-WEB-SHELL owns api/projects-core.ts (R, critic 3 item 11).
Exit: core gateway and gate tests pass; outbox, processor and live-feed tests pass; router and component tests pass; interaction router tests pass.

### 10.3 Wave 2 (parallel; each needs Wave 1 merged, and no Wave 2 package depends on another; R, critic 3 item 11)

WP-WEB-PROJECTS, WP-WEB-REPO, WP-WEB-PULLS, WP-WEB-DISCUSSIONS, WP-WEB-PLANNING, WP-DISCORD features (context menu, buttons, schedules, PR notices), WP-CHAT, WP-AUTOMATION.

### 10.4 Wave 3 (integration)

- PLAT-OPS owns main.ts. It calls each package's register function (registerDiscord, registerChat, registerWorkflow) and the platform tasks (section 10.5; R, critic 3 item 13).
- PLAT-OPS adds generated schema tests (apps/server/src/routes/api/schema.test.ts): every route answers 400 for a body that fails its schema and 404 for an unknown id, using the fake GitHub port. The per-domain tests cover success statuses, which replaces the contract.test.ts plan (R, critic 3 item 65).
- WP-DOCS finalises the README roadmap, ADRs, the App setup page and .env.example.
- Final run: typecheck, test, build. Then the live-verify list (section 11.2) goes to the owner.

### 10.5 Integration points

- routes/api/index.ts registers, in order: me and events (platform), projects (web-projects), planning (web-planning), repos and issues (web-repo), pulls (web-pulls), discussions (web-discussions), chat (chat), automation (automation).
- main.ts builds the sink list: live-feed always; discord when DISCORD_TOKEN is set; chat (chatSink) always, which does nothing without mappings. The workflow runner is not a sink (section 2.11). main.ts calls each package's register function (registerDiscord for the 30-second schedules, registerChat, registerWorkflow) and registers the platform tasks: reconcile every RECONCILE_INTERVAL_HOURS (default 6) and prune every hour (R, critic 3 items 12 and 13).
- documents.ts re-exports every *-queries.ts module, so schema.test.ts covers them.
- App.tsx imports the page entry points from sections 3.3 to 3.8.
- .env.example lists REPO_GATES, DELIVERY_RETENTION_DAYS, TOKEN_ENCRYPTION_KEY_PREVIOUS, RECONCILE_INTERVAL_HOURS, OUTBOX_MAX_ATTEMPTS and the existing DISCORD settings.

### 10.6 Merge rules

- Each package opens its own change, and CI runs typecheck, test and build (ci.yml runs typecheck, test and build today).
- A change to a file owned by another package goes to that package's owner. Nobody edits a shared seam after Wave 0 except its owner.
- Merge in wave order. A package that depends on a later change waits for it and does not stub it privately.

## 11. Coverage, acceptance and live-verify list

### 11.1 Roadmap coverage

| Roadmap item | Work packages | Status when the design is built |
| --- | --- | --- |
| 1 Projects: drafts, status, promote, custom fields (built) | existing, extended by WP-WEB-PROJECTS and WP-CORE | built; multi-select and clearing are added |
| 1 Projects: labels, milestones | WP-WEB-REPO, WP-CORE RepoGateway | built; live-verify on a throwaway repository |
| 1 Projects: assignees for any member | WP-WEB-PROJECTS (AssigneePicker), WP-CORE setAssignees | built; live-verify |
| 1 Projects: iterations setup, multi-select and other custom fields | WP-WEB-PLANNING, WP-WEB-PROJECTS (field administration) | built, with option and iteration editing (D21, D47 reversed); live-verify with `npm run live-check` |
| 1 Projects: clearing values, archive and delete items | WP-WEB-PROJECTS, WP-CORE | built; live-verify on a throwaway board |
| 1 Projects: project rename and close, draft title and body | WP-WEB-PROJECTS, WP-CORE updateProject and updateDraft | built |
| 1 Projects: card reordering, add an existing issue or PR, grouping and filtering | WP-WEB-PROJECTS, WP-CORE moveItem and addItem | built |
| 1 Projects: sub-issues (epics) | WP-WEB-REPO, WP-CORE issues | built |
| 1 Projects: sprint planning and analytics (roadmap 5) | WP-WEB-PLANNING, WP-CORE planning.ts | built with D6 limits |
| 2 Discussions: browse, participate, polls, convert with linked history | WP-WEB-DISCUSSIONS, WP-CORE discussions, store table 005 | built; live-verify on a test repository (D23) |
| 3 Pull requests: dashboard, review workspace, inline comments, approve or request changes, checks, merge | WP-WEB-PULLS, WP-CORE PullGateway and gates.ts | built; merge live-verify only on a throwaway repository |
| 4 Discord: context menus, poll buttons, PR quick actions, standups and reports | WP-DISCORD | built; live-verify in a test guild |
| 5 More: epics, sprint planning, analytics, Slack or Teams adapter, automation workflows | WP-WEB-REPO, WP-WEB-PLANNING, WP-CHAT (D18), WP-AUTOMATION | built; the chat adapter sends notices and takes commands (ADR 0013); live-verify (LV21) |
| Engineering: job queue for sinks | WP-PLATFORM outbox and worker | built |
| Engineering: reconciliation for missed webhooks | WP-PLATFORM reconcile task (section 2.4) | built; redelivers GitHub-failed deliveries; events GitHub never recorded as failed are not recovered (D33, D7) |
| Engineering: delivery-ledger pruning | WP-PLATFORM prune (section 6.3) | built |
| Engineering: rate budgeting per installation | WP-CORE budget.ts, WP-PLATFORM wiring | built; single replica (D11) |
| potomac-hq: PR queue for staging, CI status, merge gates, release view, release PR, changelog PR, deploy status, approve and request changes | WP-WEB-PULLS, WP-CORE (PullGateway, gates.ts, releases.ts, changelog.ts, repos deployments and branchChecks) | built; reads live-verify on potomac-hq; writes only after owner approval |
| potomac-hq: Discussions, milestones and labels decisions | D23, D24 | decided, not built as a choice |
| potomac-hq: HQ tasks link | D1 | not built; needs an owner decision |
| 1 Projects: PR labels and milestones; iteration configuration updates | D46, D47 | built in 2026-12; live-verify (LV22) |
| Engineering: release notices to Discord | D45 | built in 2026-12; live-verify (LV23) |
| Engineering: deployment | D64 | Dockerfile and Railway Infrastructure as Code (`.railway/railway.ts`); the image is built and booted in CI |
| Engineering: live verification tooling | D66 | `npm run live-check` for the GraphQL items on a sandbox (docs/live-checks.md) |
| Engineering: release preparation | D35 | not owned; stays a local step (R, critic 3 item 33) |
| Accessibility and DOM tests | D44 | DOM tests and an axe check built (D44 reversed in part); the manual pass (LV11) remains |
| Trackers: Jira and Linear links, sign-in, creation and status sync (ADR 0012) | packages/tracker (jira, linear, oauth, create, update, sink, inbound); apps/server routes (tracker-webhooks, auth, api/tracker); migration 009 | built; live-verify later (LV15 to LV19) |
| Trackers: generic bridge (ADR 0012) | packages/tracker (bridge); apps/server routes/tracker-webhooks.ts | built; live-verify later (LV18) |
| Owner notices for Discord and chat channels (ADR 0012, D62) | migration 010; apps/server routes/api/me.ts | built; live-verify later (LV20) |

### 11.2 Live-verify later (none of these is claimed as tested)

- LV1. The GitHub App permission and event changes in section 7 are made, and the installation accepts them.
- LV2. Each new GraphQL mutation runs against a sandbox organisation's repository and board. The mutations are listed in section 3.1.
- LV3. Recorded deliveries for sub_issues, status, deployment_status, push, installation and installation_repositories are captured from a sandbox, and their payload keys are checked against normalize.ts (VERIFY items in section 7.2).
- LV4. Discord: context menus, the modal behaviour, the 3-second deadline with real GitHub latency, buttons, poll behaviour, Manage Channels enforcement with real members, and bot permissions.
- LV5. Slack and Teams: real posts to a workspace and a Teams channel owned by the owner, and the Teams host allowlist.
- LV6. Postgres: migrations 002 to 008 on Railway, and the postgres contract suite in CI.
- LV7. potomac-hq, read only: PR list, checks, release status and deploy status with the owner's session. Creating a changelog PR or a release PR happens only after owner approval, on a sandbox branch. Merges are never tested against potomac-hq.
- LV8. Org Projects V2 boards: the gh token lacks read:project, so board checks use the owner's app session.
- LV9. The live feed through the production proxy: timeouts, reconnect and the reconnect refetch.
- LV10. The rate budget against real x-ratelimit headers, and the secondary-limit behaviour.
- LV11. A manual browser pass: keyboard, screen-reader spot check, 360 px width, and dark mode contrast.
- LV12. One automation rule on a sandbox project with a sandbox pull request.
- LV13. Discussions on a test repository with Discussions enabled: votes, answers and conversion.
- LV14. Every VERIFY item in sections 3 to 7 is checked against recorded deliveries or a live GitHub response before the matching feature is marked built (R, critic 1 section E). Named items: the merge head-mismatch message; the NEUTRAL check conclusion for required checks; pending review rules; inline comment placement; the PR file patch omission; milestone dueOn acceptance; the webhook redelivery retention; the App delivery endpoints (D33); the ProjectV2 public field (D48); and the GitHub Actions app id (checkAppId 15368). The GitHub webhook and permission quotes in section 7 come from the critic's fetch of 2026-11-29 and must be re-read live.
- LV15. Jira webhooks: the signature headers (`X-Hub-Signature`, `X-Hub-Signature-256`), the Jira Automation header `X-Open-Project-Token`, and the body Jira sends for a created issue and for a status change (ADR 0012, Live verification).
- LV16. Jira REST and OAuth: the transitions call with `expand=transitions.fields`, the remote link and comment responses, `/myself`, the Atlassian OAuth token exchange and `/me`.
- LV17. Linear: the webhook fields (`action`, `type`, `data.id`, `updatedFrom.stateId`, `actor.id`, `webhookTimestamp`), Linear's answer for a missing issue, and the OAuth viewer query.
- LV18. The bridge with a real Zapier or Make scenario, in both directions, including the 503 retry and the outbound signature check.
- LV19. End to end against a sandbox organisation and a sandbox Jira project (and a Linear team): creation, status both ways, the closing comment, linking, unlinking and the 409 path.
- LV20. Owner notices: a Discord channel that becomes unmapped, and one whose titles go off, each seen once by its linker, dismissed with `POST /api/me/notices/dismiss`, and not seen by anyone else.

### 11.3 Acceptance per package

A package is done when: every test named in its section 3 entry exists and passes; typecheck and build pass; every GraphQL document it added validates in schema.test.ts; its manual checks are recorded; and its live-verify items are handed to the owner in writing and not reported as passed.

### 11.4 Decisions needed from the owner before Wave 1

1. D4 and D5: whether Contents read and write and Deployments read are granted to the App (section 7.1).
2. D1: confirm that HQ tasks stay out of GitHub. Still open (asked 2026-12-07; the owner chose to decide later).
3. D23: confirm that Discussions stay disabled on potomac-hq.
4. D18: answered. Chat commands were built in 2026-12 (ADR 0013).
5. D21: answered. Option editing was built in 2026-12; organisation issue fields stay out.
6. The App permission and event changes in section 7 are approved for the installation on the organisation.
7. Decisions D31 to D49 (section 9). The owner may reverse any of them. D31 (channel audience), D34 (workflows are not sinks; ADR 0011), D38 (Discord merges into main refused) and D41 (token expiry) matter most.
8. Branch protection on main and staging, before any merge feature ships: the five required checks by name, one approval, enforce admins, and no direct pushes. The app is not the enforcement point (R, critic 2 item 21; critic 3 item 5a).
9. Narrow the App's repository access to selected repositories, and review the other Apps with all-repository access (map; R, critic 3 item 5b).
10. The deploy path: set RAILWAY_TOKEN_TEST, RAILWAY_TOKEN_PRODUCTION and RAILWAY_SERVICE, or delete the Deploy job (map; R, critic 3 item 5c).
11. Release preparation stays manual (D35; R, critic 3 item 5d).
12. The merge approval model. The app acts as Mikey and cannot approve his own PRs (map row 105, untested). Choose a second approving login, or the typed version with mainMergers (D38; R, critic 2 item 6).

### 11.5 potomac-hq facts this design relies on (read-only clone, 2026-11-29)

- The repository is public. Feature PRs merge into staging with a CHANGELOG line (conventions.md:13-19). A staging-to-main PR is the release, and merging it publishes a GitHub release and deploys production (conventions.md:24-43).
- ci.yml: five PR checks (Domain tests, nothing installed; Types, boundaries, unit and integration tests; End-to-end tests; Changelog gate; Container builds and starts). Only staging may be merged into main (ci.yml:98-103). The changelog gate applies to every PR into staging except Dependabot (ci.yml:105-111). The Deploy job is skipped when its secrets are unset (ci.yml:188-196).
- CHANGELOG.md: "## [Unreleased]" and "## [x.y.z] - date" headings with "- " bullets. check.mjs requires entries under the version and an empty Unreleased section for main (check.mjs:22-29).
- tool-boundaries.md and decisions 0007 and 0021: HQ tasks and company work live in HQ, and GitHub is not a boundary for them.
- Facts from the owner's brief and the map (R, critic 3 item 35 review): no milestones; 13 labels; one issue ever (#2, closed), so the earlier "no issues exist" was wrong; Discussions are disabled; the team does not use GitHub Projects yet; no required checks, 0 approvals and enforce_admins false on main and staging (map rows 88, 101, 104).

## 12. Changes from review

Revision 2 applies the three critiques: GitHub facts (critic 1), security, privacy and potomac-hq policy (critic 2), and feasibility and completeness (critic 3). Factual claims were checked against the schema snapshot (packages/core/schema/github.graphql), potomac-hq ci.yml, conventions.md and workflow.md, ADR 0001 to 0004, CONTEXT.md, the codebase map (lines 1 to 105 read in full; the rest through the critic's citations), package.json and tsconfig.json. Webhook, permission and rate-limit quotes from critic 1 come from its own fetch of 2026-11-29 and were not re-read live, so they are marked VERIFY (LV14). Changes were made in place with Edit, because the full file is too large for one Write; the section structure is unchanged, and each applied fix is marked (R).

### Critic 1 (GitHub facts)
- A1 applied: iteration input is startDate, duration and generated iterations (schema:26430-26439).
- A2 applied: option descriptions are "" when absent (schema:26749-26750).
- A3 applied: MULTI_SELECT creation with multiSelectOptions (schema:5992, 25557).
- A4 applied: promote resolves repositoryId first (schema:4906-4915).
- A5 applied: refs/heads/ prefix on changelog branches (schema:6161-6164).
- A6 applied: closedIssueCount, openIssueCount and DateTime dueOn (schema:17279, 17334, 17296).
- A7 applied: membersWithRole has no query; client-side filter; assignableUsers(query:) for repositories (schema:22072-22086, 33248).
- A8 applied: IssueFilter labels is a list and milestoneNumber a String (schema:14782, 14795).
- A9 partly rejected: Discussion.isAnswered exists (schema:8395), so answered uses it. commentCount and hasPoll follow the critic.
- A10 applied: latestStatus, DeploymentStatus.state and environmentUrl (schema:7780, 8168, 8159).
- A11 applied: requestReviewers uses union: true (schema:36512).
- A12 confirmed, no edit: the review state is COMMENTED (schema:29117); the submission event stays COMMENT.
- A13 applied: nine conclusions mapped (schema:2566-2595); NEUTRAL marked VERIFY.
- A14 applied: mergeStateStatus gate and allowed merge methods (schema:17100-17124, 33847, 34185, 34367).
- A15 applied: head pre-check, then mergePullRequest with expectedHeadOid (schema:16827); 405 mapped; 409 text VERIFY.
- B1 applied: status uses sha; push uses after (7.2).
- B2 applied: requested_action, rerequested and requested dropped (7.2).
- B3 applied: label needs Metadata read (7.2).
- B4 applied: projects_v2 events are public preview and organisation-scoped (7.2).
- B5 applied: discussion events are public preview (7.2).
- B6 applied: deployment_status not subscribed (D39).
- B7 applied: sub_issues keys and Issues read; installation and installation_repositories keys (7.2).
- C1 applied: update-branch needs Contents on the head repository (7.1; 5.6).
- C2 applied: Projects V2 is org-only; user owners get 422 (D42; ADR 0002 lines 26-27).
- D1 applied: approve refused on one's own PR; request-changes VERIFY (3.6; 5.6).
- D2 applied: token refresh serialized per user; failed refresh is ReauthRequired (4.4; D41).
- D3 applied: null node for an unreadable repository maps to 404 (4.4; 5.5).
- D4 applied: limits read from headers; resource keys; GraphQL cost (2.5).
- D5 applied: 2,000 points a minute; 80 a minute and 500 an hour for content (2.5; rule 15).
- D6 applied: rate-limit GraphQL errors map to 429; timeouts to 502 or 504 (3.1; 5.5).
- D7 applied: no automatic redelivery; 10-second answer; retention VERIFY; pruning note (6.3; 7.2; D33).
- D8 applied: 3,000-file cap (3.6; 5.6).
- D9 confirmed, no edit: the server already requires a body for reviews other than APPROVE (5.6).
- D10 applied: dueOn sent as midnight UTC; null clearing VERIFY (3.5; 5.2).
- D11 applied: draft assignees sent as the full list (3.1; 3.4).
- D12 applied: no discussion-to-issue mutation; conversion is createIssue, comment, link (3.7; 5.7).
- D13 applied: hasIssuesEnabled gates issues (3.5; 5.3).
- D14 applied: public-preview note; votes need a confirm (7.2; D14).
- E recorded as LV14. Not claimed as verified. Discord, Slack and Teams facts were not in critic 1's scope, so their VERIFY marks stay.
- F confirmed, no change.

### Critic 2 (security, privacy, potomac-hq policy)
- 1 applied: Discord and chat output only for PUBLIC repositories, per-send linker check, private repositories produce nothing (D31; rule 3; 3.9; 3.10). Rejected in part: critic 3's "generic text or counts" for private repositories, because counts also reveal activity.
- 2 applied: project invalidations only when readable as the subscriber, 5-minute cache (2.3; rule 2; D10). Boards poll instead (D32).
- 3 applied: workflows are a separate job kind consumed by a workflow task, under ADR 0011 (2.11; 4.7; rule 5; D34).
- 4 applied: potomac-hq deny list and a zero-write fixture test (3.11; rule 29).
- 5 applied: isCrossRepository and headRepository in gates and tests (4.1; 5.4; 3.6). The ci.yml fix is an owner action in potomac-hq (5.4).
- 6 applied: mainMergers; Discord refuses main (D38; 5.4; rule 7). The approval model is an owner choice (11.4 item 12).
- 7 applied: default-deny without a gate entry; malformed REPO_GATES stops boot (5.4; 3.6).
- 8 applied: visibilityConfirm convention with a server re-check; null visibility blocks confirm (5.0; rule 6; D14).
- 9 applied: sanitiser, CSP and hostile-body tests (3.3; rule 23).
- 10 applied: ephemeral by default (3.9; 4.5).
- 11 applied: forInstallation removed; autocomplete uses the clicker's token (4.4; 4.5; 3.9).
- 12 applied: head oid carried in approve and merge custom ids (3.9; 4.5).
- 13 applied: checkAppId; STATUS items never satisfy a required name (5.4; 4.1). The app id 15368 is VERIFY (LV14).
- 14 applied: :itemId checks; chat list and delete rules; project-scoped chat ids (D43); Manage Channels for /standup and /report (5.0; 5.8; 5.9; 3.9; 3.10; rule 14, 22).
- 15 applied: logout and /unlink disable rules and schedules, and tokens are deleted when unused (3.9; 3.11; 5.9; rule 30).
- 16 applied: fixed error text, redirect error, timeout, and a sealed-URL test (2.10; 3.10; rule 25).
- 17 applied: allowed_mentions, escaping and tests (3.9; 3.10; rule 24).
- 18 applied: context-menu quoting and channel refusal (3.9).
- 19 applied in part: Origin check and JSON on every mutation (5.0; rule 17). Rejected as a basis: workflow.md has no subdomain text, so the citation is unverified. The defence stands on its own.
- 20 applied: denyWrites for potomac-hq (D40; D24; 5.4 example).
- 21 applied: branch protection is an owner precondition, and the app is not the enforcement point (3.6; 11.4 item 8).
- 22 applied: update-branch blocked for main from staging; CR, LF, "#" and "[" refused; the server builds the bullet (5.6; 3.6).
- 23 applied: commit and PR text rules (3.6).
- 24 applied: (a) rule 4 restated to allow owner_login and installation id, and never titles or bodies; (b) viewerCanRead is user-token only; (c) checks ref uses $branch; (d) release PRs tested only on a throwaway repository; (e) selected-repository installation (D49).

### Critic 3 (feasibility and completeness)
- 1 applied: workflows out of sinksFor, with a separate runner (2.11; 4.7; D34).
- 2 applied: PUBLIC-only output (D31). Partly rejected: see critic 2 item 1.
- 3 applied: option (b), board polling every 120 seconds with coalescing (D32; 4.8).
- 4 applied: reconcile redelivers GitHub-failed deliveries; the unrecovered gap is documented (2.4; D33).
- 5 applied: owner actions 8 to 12 in 11.4 (protection, narrow access, deploy path, release prep, approval model).
- 6 applied: Wave 0 split into 0a and 0b (10.1).
- 7 applied: baseline commit before Wave 0 (10.1).
- 8 applied: root files owned by 0a; core scripts by CORE-1; migrate.ts by PLAT-STORE. No root edit for chat or automation (10.1).
- 9 applied: assertItemInProject in shared.ts (3.2; rule 22).
- 10 applied: tab mount points in Wave 0b (3.3; 10.1).
- 11 applied: api/projects-core.ts in the shell; WP-WEB-PLANNING no longer depends on WP-WEB-PROJECTS (3.3; 3.8; 4.8; 10.3).
- 12 applied: CORE-1 first; access.ts and budget.ts in Wave 0a; WorkerTask registry (4.2; 10.2).
- 13 applied: register functions; PLAT-OPS owns main.ts (4.2; 10.4; 10.5).
- 14 applied: events block between markers owned by PLAT-SYNC (3.2; 3.12).
- 15 applied: testing exports named (10.1).
- 16 applied: built-in fields hidden (3.4; D21).
- 17 applied: splits for CORE, PLATFORM, PROJECTS, PULLS and DISCORD. WP-WEB-REPO stays one agent.
- 18 applied: one outbox signature (4.2).
- 19 applied: per-name check rule with the push-run case (5.4).
- 20 applied: channel flags, listAllMappings, discussionForIssue, unlinkDiscord behaviour, and migrations 004 and 007 (4.3; 6.1).
- 21 applied: per-channel jobs; 403 and 404 counted inside the sink; no idempotency key noted (3.2; 3.9).
- 22 applied: observe takes resource and limit; Octokit hook; cost units (4.1; 4.4).
- 23 applied: GitHubRequestError and GraphQLRequestError adapters, owned by github.ts (4.1; 4.4).
- 24 applied: ReadGateways are read-only views (4.1).
- 25 applied: forInstallation removed (4.4; 4.5).
- 26 applied: nodeId semantics; Invalidation has no owner (4.2).
- 27 applied: route ids resolve through get() (5.0).
- 28 applied: paged item lists; setAssignees refuses truncated lists; listRepos pages (3.1; 4.1; 5.2).
- 29 applied: FIELD_CONFIG extended (3.1).
- 30 applied: hasDiscussionsEnabled checked first (3.7).
- 31 applied: section 3.4 reference fixed; body-less POST wording; outbox column list (5.1; 5.0; 6.1; rule 17).
- 32 applied: D21 rewritten (section 9).
- 33 applied as a decision: release preparation not owned (D35).
- 34 applied: D9 amends ADR 0002 line 17 and ADR 0003 lines 19 and 26 (section 9; 3.12).
- 35 applied: ADR 0001 list, ADR 0011, CONTEXT.md lines 17, 23 and 28, and unsupported user-owned installs (3.12; D42).
- 36 applied: D31 to D49 added, with the critic's D31 to D38 numbers kept.
- 37 applied: promote policy (D37; 3.4).
- 38 applied: Status rule (D36).
- 39 applied: promote dialog with paged repositories (3.4).
- 40 applied: draft, focus and project-switch deliverables (3.4).
- 41 applied: sign-in and reauth in the shell (3.3).
- 42 applied: hero copy (3.3).
- 43 applied as a decision: no automated accessibility check this round (D44; LV11).
- 44 applied as a decision: no DOM test setup (D44).
- 45 applied: bot.test.ts and command JSON tests (3.9).
- 46 applied: notifier describes assignee and field changes (3.9).
- 47 applied: autocomplete cache (3.9).
- 48 applied: /link refused while linked; /unlink first (3.9).
- 49 applied: per-user read limit of 120 a minute (2.5; rule 15).
- 50 applied: test list (3.2).
- 51 deferred: potomac-hq PR template and CODEOWNERS belong to the potomac-hq owner.
- 52 applied: attribution rules (3.6).
- 53 applied as a decision: D45 deferred.
- 54 applied: glossary and naming (3.12).
- 55 applied as a decision: D46 deferred.
- 56 applied as a decision: D47 deferred.
- 57 applied: Discord confirms show VisibilityWarning text; merges into main refused (3.9; D38).
- 58 applied: convert shows VisibilityWarning (3.7).
- 59 applied: label and milestone VisibilityWarning (3.5).
- 60 applied: project visibility (D48; VERIFY).
- 61 applied: workflow tests (3.11).
- 62 applied: platform tests (3.2).
- 63 applied: pulls tests (3.6).
- 64 applied: discussions tests (3.7).
- 65 applied: contract test replaced by generated schema tests (10.4).
- 66 applied: repository choice for /pr and /discussion (3.9).
- 67 applied: conflicting changelog PRs (5.4).
- 68 applied: startup warning for a missing web build (3.2).
- 69 applied: Postgres required in production (3.2; 6.2).
- 70 applied: per-channel coalescing (3.9).
- 71 applied: shape tests for VERIFY subjects (3.2).
- 72 applied: analytics population (3.8).
- 73 applied: release "behind" count explained (3.6).

### Not applied, and why
- Critic 1 section E (VERIFY list): recorded as LV14, not resolved.
- Critic 2 item 5 ci.yml fix and critic 3 item 51 potomac-hq PR template and CODEOWNERS: potomac-hq owner actions, outside this design.
- Critic 2 item 6 approval model: an owner choice (11.4 item 12).

(End of design.)
