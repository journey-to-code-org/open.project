// The end-to-end harness for the Jira flow (ADR 0012). It wires the real server app, outbox worker, tracker runtime,
// sink resolver and MemoryStore, the way main.ts does, and fakes only the network edges: the GitHub gateways, the Jira
// REST API and Atlassian's sign-in endpoints. Used by tracker-flow.test.ts; nothing here touches the network or reads a
// real secret.
import { createHmac } from "node:crypto";
import { NotFoundError, type ActingGateways } from "@open-project/core";
import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore } from "@open-project/store";
import {
  JobEventProcessor,
  OutboxWorker,
  signGitHubPayload,
  type Logger,
  type Outbox,
  type OutboxJob,
  type OutboxStore,
} from "@open-project/sync";
import {
  createJiraAdapter,
  createTracker,
  parseTrackerRoutes,
  type TrackerRuntime,
} from "@open-project/tracker";
// The Atlassian sign-in endpoints the server calls (ADR 0012, D52). The fake answers only these two.
const ATLASSIAN_TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const ATLASSIAN_ME_URL = "https://api.atlassian.com/me";
import { buildApp } from "../app";
import { LiveFeed, type FeedAccess } from "../live-feed";
import { createSinkResolver } from "../sink-resolver";
import { createFakeGitHubPort } from "./fake-github";

export const JIRA_SECRET = "jira-secret";
export const GITHUB_SECRET = "gh-secret";
export const PUBLIC_URL = "https://op.example.test";
export const GITHUB_ID = 7;
/** A second GitHub person, who can sign in to open.project but is not the creator. */
export const OTHER_GITHUB_ID = 2;
/** The Atlassian application's OAuth client. The secret is a fixture: it must never reach a log or a reply. */
export const ATLASSIAN = { clientId: "atl-client", clientSecret: "atl-secret" };
export const T0 = Date.parse("2026-11-29T12:00:00Z");

export const ISSUE_URL = "https://github.com/acme/widgets/issues/7";
const REPO_ID = "R_1";
const BOARD_ID = "PVT_1";
const ITEM_ID = "PVTI_1";

/** The status options on the GitHub board's Status field. */
export const STATUS_OPTIONS = {
  todo: { id: "O_todo", name: "Todo" },
  progress: { id: "O_progress", name: "In progress" },
  done: { id: "O_done", name: "Done" },
};

/** Route for PHQ tickets to the repository, as an issue with no board. */
export const PLAIN_ROUTE = { provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets" };
/** Route for PHQ tickets to the repository, as an issue on a board, with the status copied both ways. */
export const BOARD_ROUTE = {
  provider: "jira",
  project: "PHQ",
  kind: "issue",
  repository: "acme/widgets",
  githubProject: { owner: "acme", number: 1 },
  initialStatus: "Todo",
  syncStatus: true,
};

// ---- Jira fake: a ticket table answering the REST calls the adapter makes. ----

export interface JiraTicket {
  id: string;
  key: string;
  summary: string;
  description: string;
  projectKey: string;
  issueType: string;
  labels: string[];
  creatorId: string;
  creatorName: string;
  statusName: string;
  /** Jira's statusCategory key: "new", "indeterminate" or "done". */
  statusKey: string;
}

export interface JiraCall {
  method: string;
  url: string;
  body: unknown;
}

export interface FakeJira {
  fetchFn: typeof fetch;
  calls: JiraCall[];
  tickets: Map<string, JiraTicket>;
}

/** The three Jira statuses, one per category, with the transition that reaches each. */
const JIRA_STATUSES = [
  { id: "10100", name: "To Do", key: "new", transitionId: "11" },
  { id: "10101", name: "In Progress", key: "indeterminate", transitionId: "21" },
  { id: "10102", name: "Done", key: "done", transitionId: "31" },
];

export function createFakeJira(initial: JiraTicket[]): FakeJira {
  const tickets = new Map(initial.map((ticket) => [ticket.id, { ...ticket }]));
  const calls: JiraCall[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body });
    return answerJira(tickets, method, new URL(url), body);
  }) as typeof fetch;
  return { fetchFn, calls, tickets };
}

function answerJira(tickets: Map<string, JiraTicket>, method: string, url: URL, body: unknown): Response {
  if (method === "GET" && url.pathname === "/rest/api/3/myself") return json(200, { accountId: "self-1" });
  const match = /^\/rest\/api\/3\/issue\/(\d+)(?:\/(transitions|comment|remotelink))?$/.exec(url.pathname);
  const ticket = match ? tickets.get(match[1] ?? "") : undefined;
  if (!match || !ticket) return json(404, { errorMessages: ["Issue does not exist or you do not have permission to see it."] });
  const sub = match[2];
  if (sub === undefined) return method === "GET" ? json(200, issueJson(ticket)) : json(404, {});
  if (sub === "transitions" && method === "GET") {
    return json(200, {
      transitions: JIRA_STATUSES.map((s) => ({
        id: s.transitionId,
        name: `Move to ${s.name}`,
        to: { id: s.id, name: s.name, statusCategory: { key: s.key, name: s.name } },
      })),
    });
  }
  if (sub === "transitions" && method === "POST") {
    const target = JIRA_STATUSES.find((s) => s.transitionId === transitionIdOf(body));
    if (!target) return json(400, { errorMessages: ["Transition is not available"] });
    ticket.statusName = target.name;
    ticket.statusKey = target.key;
    return new Response(null, { status: 204 });
  }
  if (sub === "comment" && method === "POST") return json(201, { id: "c-1" });
  if (sub === "remotelink" && method === "POST") return json(201, { id: 1 });
  return json(404, {});
}

function transitionIdOf(body: unknown): string | null {
  const id = (body as { transition?: { id?: unknown } } | undefined)?.transition?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : null;
}

function issueJson(ticket: JiraTicket): unknown {
  return { id: ticket.id, key: ticket.key, fields: issueFields(ticket) };
}

function issueFields(ticket: JiraTicket) {
  return {
    summary: ticket.summary,
    description: textAdf(ticket.description),
    project: { key: ticket.projectKey },
    issuetype: { name: ticket.issueType },
    status: { name: ticket.statusName, statusCategory: { key: ticket.statusKey } },
    labels: ticket.labels,
    creator: { accountId: ticket.creatorId, displayName: ticket.creatorName },
  };
}

function textAdf(text: string) {
  return { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** The plain text of an ADF document the adapter posted: paragraphs joined by blank lines, hard breaks as newlines. */
export function adfPlainText(doc: unknown): string {
  type Node = { type?: string; text?: string; content?: Node[] };
  const blocks = (doc as Node | undefined)?.content ?? [];
  return blocks
    .map((paragraph) => (paragraph.content ?? []).map((node) => (node.type === "hardBreak" ? "\n" : (node.text ?? ""))).join(""))
    .join("\n\n");
}

/** The texts of the comments posted to one Jira ticket, in order. */
export function jiraComments(jira: FakeJira, ticketId: string): string[] {
  return jira.calls
    .filter((c) => c.method === "POST" && c.url.endsWith(`/issue/${ticketId}/comment`))
    .map((c) => adfPlainText((c.body as { body?: unknown } | undefined)?.body));
}

/** The Jira payload for a newly created ticket, in the shape Jira sends. */
export function jiraIssueCreated(ticket: JiraTicket, timestamp: number) {
  return {
    timestamp,
    webhookEvent: "jira:issue_created",
    issue: { id: ticket.id, key: ticket.key, fields: issueFields(ticket) },
    user: { accountId: ticket.creatorId, displayName: ticket.creatorName },
  };
}

/** The Jira payload for a status change, with the changelog id that makes each change its own delivery. */
export function jiraStatusChanged(args: {
  ticket: JiraTicket;
  timestamp: number;
  changelogId: string;
  fromName: string;
  toName: string;
  actor: { accountId: string; displayName: string };
}) {
  return {
    timestamp: args.timestamp,
    webhookEvent: "jira:issue_updated",
    issue: { id: args.ticket.id, key: args.ticket.key, fields: issueFields(args.ticket) },
    changelog: { id: args.changelogId, items: [{ field: "status", fromString: args.fromName, toString: args.toName }] },
    user: args.actor,
  };
}

export function jiraSignature(raw: string): string {
  return `sha256=${createHmac("sha256", JIRA_SECRET).update(raw, "utf8").digest("hex")}`;
}

// ---- GitHub fake: the gateway methods the tracker calls, answering from a small state the test can change. ----

export interface FakeGitHub {
  gateways: ActingGateways;
  state: { visibility: "PUBLIC" | "PRIVATE"; issueState: "OPEN" | "CLOSED"; onBoard: boolean; itemStatusId: string | null };
  issueCreates: { repoId: string; input: { title: string; body?: string; projectV2Ids?: string[] } }[];
  statusWrites: { projectId: string; itemId: string; fieldId: string; optionId: string }[];
}

export function createFakeGitHub(): FakeGitHub {
  const state: FakeGitHub["state"] = { visibility: "PRIVATE", issueState: "OPEN", onBoard: false, itemStatusId: null };
  const issueCreates: FakeGitHub["issueCreates"] = [];
  const statusWrites: FakeGitHub["statusWrites"] = [];

  const issueTitle = () => issueCreates[0]?.input.title ?? "";
  const issueSummary = () => ({
    id: "I_1",
    number: 7,
    title: issueTitle(),
    state: state.issueState,
    url: ISSUE_URL,
    labels: [],
    milestone: null,
    assignees: [],
    updatedAt: "2026-11-29T12:00:00Z",
    closedAt: state.issueState === "CLOSED" ? "2026-11-29T12:30:00Z" : null,
  });
  const statusOption = (id: string | null) => Object.values(STATUS_OPTIONS).find((o) => o.id === id) ?? null;

  const projects = {
    findProjectId: async (owner: string, number: number) => {
      if (owner !== "acme" || number !== 1) throw new NotFoundError(`Project ${owner}#${number}`);
      return BOARD_ID;
    },
    isPublic: async () => false,
    getProjectFields: async () => [
      { id: "F_status", name: "Status", dataType: "SINGLE_SELECT", options: Object.values(STATUS_OPTIONS) },
    ],
    setStatus: async (projectId: string, itemId: string, fieldId: string, optionId: string) => {
      statusWrites.push({ projectId, itemId, fieldId, optionId });
      state.itemStatusId = optionId;
    },
    getItem: async (itemId: string) => ({
      id: itemId,
      status: statusOption(state.itemStatusId),
      content: { type: "ISSUE", id: "I_1", number: 7, title: issueTitle(), url: ISSUE_URL, state: state.issueState, repository: "acme/widgets" },
      assignees: [],
      fields: [],
      project: { id: BOARD_ID, title: "Roadmap", url: "https://github.com/orgs/acme/projects/1" },
    }),
  };
  const repos = {
    getRepo: async (owner: string, name: string) => ({
      id: REPO_ID,
      owner,
      name,
      nameWithOwner: `${owner}/${name}`,
      visibility: state.visibility,
      defaultBranch: "main",
      archived: false,
      viewerPermission: "WRITE",
      hasDiscussionsEnabled: false,
      hasIssuesEnabled: true,
    }),
  };
  const issues = {
    create: async (repoId: string, input: FakeGitHub["issueCreates"][number]["input"]) => {
      issueCreates.push({ repoId, input });
      if (input.projectV2Ids?.length) state.onBoard = true;
      return issueSummary();
    },
    getByNodeId: async (id: string) =>
      id === "I_1"
        ? {
            ...issueSummary(),
            body: "",
            author: "ada",
            parent: null,
            subIssues: [],
            subIssuesCompleted: 0,
            subIssuesTotal: 0,
            projectItems: state.onBoard ? [{ id: ITEM_ID, projectId: BOARD_ID, projectTitle: "Roadmap" }] : [],
          }
        : null,
  };
  const gateways = createFakeGateways({
    projects,
    repos,
    issues,
  } as unknown as Partial<ActingGateways>);
  return { gateways, state, issueCreates, statusWrites };
}

// ---- Atlassian sign-in fake: the token request and the profile request, nothing else (ADR 0012, D52). ----

/** The Atlassian account each sign-in code proves. "creator-again" is a second sign-in as the creator's account. */
const ATLASSIAN_ACCOUNTS: Record<string, { accountId: string; name: string }> = {
  "creator-code": { accountId: "acc-1", name: "Ada" },
  "creator-again": { accountId: "acc-1", name: "Ada" },
  "attacker-code": { accountId: "acc-9", name: "Mallory" },
};

export interface FakeAtlassian {
  fetchFn: typeof fetch;
  calls: { method: string; url: string }[];
}

/**
 * Atlassian's sign-in: the token request answers a token for a known code, and only with the right client secret. The
 * profile request answers the account behind that token. Any other request is refused, so no test reaches the network.
 */
export function createFakeAtlassian(accounts: Record<string, { accountId: string; name: string }> = ATLASSIAN_ACCOUNTS): FakeAtlassian {
  const calls: { method: string; url: string }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    calls.push({ method, url });
    if (method === "POST" && url === ATLASSIAN_TOKEN_URL) {
      const body = JSON.parse(String(init?.body)) as { code?: string; client_secret?: string };
      const account = body.code ? accounts[body.code] : undefined;
      if (!account || body.client_secret !== ATLASSIAN.clientSecret) return json(400, { error: "invalid_grant" });
      return json(200, { access_token: `token-${body.code}` });
    }
    if (method === "GET" && url === ATLASSIAN_ME_URL) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const account = accounts[(headers.Authorization ?? "").replace("Bearer token-", "")];
      return account ? json(200, { account_id: account.accountId, name: account.name }) : json(401, {});
    }
    return json(404, {});
  }) as typeof fetch;
  return { fetchFn, calls };
}

// ---- The harness: the real app, worker, runtime and store, with the fakes above. ----

export interface LogLines {
  log: Logger;
  text(): string;
}

/** A logger that keeps every line, so a test can check what was written down. */
export function recordingLog(): LogLines {
  const lines: string[] = [];
  const write = (obj: unknown, msg?: string) => {
    lines.push(`${msg ?? ""} ${JSON.stringify(obj) ?? ""}`);
  };
  return { log: { info: write, warn: write, error: write }, text: () => lines.join("\n") };
}

export interface TrackerHarness {
  app: Awaited<ReturnType<typeof buildApp>>;
  store: MemoryStore;
  tracker: TrackerRuntime;
  worker: OutboxWorker;
  jira: FakeJira;
  atlassian: FakeAtlassian;
  github: FakeGitHub;
  logs: LogLines;
  clock: { now: number };
}

export interface HarnessOptions {
  /** TRACKER_ROUTES as the server would parse them. Defaults to the plain route first, then the board route. */
  routes?: unknown[];
}

const ALLOW_ALL: FeedAccess = {
  viewerCanRead: async () => true,
  contentReadable: async () => true,
  projectReadable: async () => true,
};

export function initialTickets(): JiraTicket[] {
  return [
    {
      id: "10001",
      key: "PHQ-7",
      summary: "Checkout fails on Safari",
      description: "Safari drops the cart after sign-in.",
      projectKey: "PHQ",
      issueType: "Task",
      labels: [],
      creatorId: "acc-1",
      creatorName: "Ada",
      statusName: "To Do",
      statusKey: "new",
    },
  ];
}

export async function buildTrackerHarness(options: HarnessOptions = {}): Promise<TrackerHarness> {
  const clock = { now: T0 };
  const now = () => clock.now;
  const store = new MemoryStore(now);
  // A real sign-in records the GitHub user before any link or notice refers to it (the store checks that, as Postgres does).
  for (const githubId of [GITHUB_ID, OTHER_GITHUB_ID]) {
    await store.upsertUser({
      githubId,
      login: githubId === GITHUB_ID ? "ada" : "mallory",
      tokens: { accessToken: "test-token", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
    });
  }
  const jira = createFakeJira(initialTickets());
  const atlassian = createFakeAtlassian();
  const github = createFakeGitHub();
  const logs = recordingLog();

  const tracker = createTracker({
    store,
    forUser: async (githubId: number) => {
      if (githubId !== GITHUB_ID) {
        const expired = new Error("sign in again");
        expired.name = "ReauthRequired";
        throw expired;
      }
      return github.gateways;
    },
    adapters: {
      jira: createJiraAdapter(
        {
          baseUrl: "https://jira.example.test",
          email: "bot@example.test",
          apiToken: "jira-token",
          webhookSecret: JIRA_SECRET,
          accountId: "self-1",
        },
        jira.fetchFn,
      ),
    },
    routes: parseTrackerRoutes(JSON.stringify(options.routes ?? [PLAIN_ROUTE, BOARD_ROUTE]), { jira: true, linear: false, bridge: false }),
    repoGates: [],
    publicUrl: PUBLIC_URL,
    // Jira links a person by signing in to Jira (D52), so the creator's comment carries the sign-in link, not a code.
    linking: { jira: "oauth" },
    now,
    log: logs.log,
  });

  const resolver = createSinkResolver({
    store,
    discord: false,
    chat: false,
    tracker: { sinkNames: (event) => tracker.sinkNames(event) },
    log: logs.log,
  });
  const outbox: Outbox = { enqueue: (input) => store.enqueueEvent(input) };
  const processor = new JobEventProcessor(outbox, logs.log, { resolver, now });

  const feed = new LiveFeed({ access: ALLOW_ALL, log: logs.log });
  const outboxStore: OutboxStore = {
    claimJobs: (o) => store.claimJobs(o) as Promise<OutboxJob[]>,
    completeJob: (id) => store.completeJob(id),
    failJob: (id, o) => store.failJob(id, o),
  };
  const worker = new OutboxWorker({
    store: outboxStore,
    sinks: [feed, tracker.inboundSink],
    resolveSink: (name) => (name.startsWith("tracker:") ? tracker.sinkFor(name) : null),
    excludeSinks: ["workflow"],
    log: logs.log,
    maxAttempts: 8,
    now,
  });

  const app = await buildApp({
    store,
    github: createFakeGitHubPort({
      // "ok" is the creator signing in to GitHub; "ok-2" is a second person.
      completeLogin: async (code: string) => {
        if (code === "ok") return { githubId: GITHUB_ID, login: "ada" };
        if (code === "ok-2") return { githubId: OTHER_GITHUB_ID, login: "mallory" };
        throw new Error("bad code");
      },
    }),
    processor,
    feed,
    sessionSecret: "x".repeat(32),
    webhookSecret: GITHUB_SECRET,
    webUrl: PUBLIC_URL,
    publicUrl: PUBLIC_URL,
    logger: false,
    tracker,
    oauth: { jira: ATLASSIAN, linear: null },
    oauthFetch: atlassian.fetchFn,
  });

  return { app, store, tracker, worker, jira, atlassian, github, logs, clock };
}

/** POSTs a Jira webhook with its HMAC signature over the raw body (or the given signature). */
export function postJiraWebhook(h: TrackerHarness, payload: unknown, signature?: string) {
  const raw = JSON.stringify(payload);
  return h.app.inject({
    method: "POST",
    url: "/webhooks/jira",
    headers: { "content-type": "application/json", "x-hub-signature": signature ?? jiraSignature(raw) },
    payload: raw,
  });
}

/** POSTs a GitHub webhook, signed over the raw body with the server's webhook secret. */
export function postGitHubEvent(h: TrackerHarness, event: string, delivery: string, payload: unknown, signature?: string) {
  const raw = JSON.stringify(payload);
  return h.app.inject({
    method: "POST",
    url: "/webhooks/github",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": signature ?? signGitHubPayload(GITHUB_SECRET, raw),
    },
    payload: raw,
  });
}

/**
 * One browser's walk through the Jira sign-in (ADR 0012, D52): the GitHub sign-in that the tstart link starts, the
 * Atlassian sign-in that GitHub's callback sends the browser to, and the return to the server. "ok" is the creator
 * signing in to GitHub, "ok-2" a second person; the tracker code names the Atlassian account. The responses are returned
 * so a scenario can assert on each step. Nothing is bound until the person confirms.
 */
export async function signInToTracker(h: TrackerHarness, who: { githubCode: string; trackerCode: string }) {
  const login = await h.app.inject({ url: "/auth/github/login?tstart=jira" });
  const githubState = new URL(String(login.headers.location)).searchParams.get("state") ?? "";
  const github = await h.app.inject({
    url: `/auth/github/callback?code=${who.githubCode}&state=${githubState}`,
    cookies: { op_oauth: login.cookies.find((c) => c.name === "op_oauth")?.value ?? "" },
  });
  const sid = github.cookies.find((c) => c.name === "op_sid")?.value ?? "";
  const tstate = github.cookies.find((c) => c.name === "op_tstate")?.value ?? "";
  // The GitHub callback's redirect is the Atlassian authorize URL, which carries the state the callback checks.
  const trackerState = new URL(String(github.headers.location)).searchParams.get("state") ?? "";
  const back = await h.app.inject({
    url: `/auth/tracker/callback?code=${who.trackerCode}&state=${trackerState}`,
    cookies: { op_sid: sid, op_tstate: tstate },
  });
  const proof = back.cookies.find((c) => c.name === "op_tproof")?.value ?? "";
  return { login, github, back, sid, proof };
}

/** The confirm POST from the browser, with its session and the proof of the tracker account (a JSON body, same origin). */
export function confirmTrackerLink(h: TrackerHarness, sid: string, proof: string) {
  return h.app.inject({
    method: "POST",
    url: "/auth/tracker/confirm",
    headers: { "content-type": "application/json", origin: PUBLIC_URL },
    cookies: { op_sid: sid, op_tproof: proof },
    payload: {},
  });
}
