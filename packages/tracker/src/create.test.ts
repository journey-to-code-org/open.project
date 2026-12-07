import {
  GitHubRequestError,
  NotFoundError,
  type ActingGateways,
  type DiscussionSummary,
  type IssueSummary,
  type ProjectField,
  type RepoGateConfig,
  type RepoInfo,
} from "@open-project/core";
import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore } from "@open-project/store";
import type { Logger } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { handleCreated } from "./create";
import { noLinkingCommentText, oauthLinkCommentText, trackerLinkId } from "./link";
import {
  TrackerError,
  type ExternalTicket,
  type InboundEvent,
  type TrackerAdapter,
  type TrackerDeps,
  type TrackerLink,
  type TrackerRoute,
} from "./types";

const NOW = 1_800_000_000_000;
const BROWSE = "https://acme.atlassian.net/browse/PHQ-12";
const ISSUE_URL = "https://github.com/acme/widgets/issues/7";
const BODY = `Created from PHQ-12: ${BROWSE}\n\nSteps to reproduce.`;

const REFUSED_ACCESS = "Not created on GitHub: the linked GitHub account cannot create work in that place.";
const REFUSED_PUBLIC = "Not created on GitHub: the target is public, and this route does not allow public targets.";
const REFUSED_AUTOMATION = "Not created on GitHub: that repository does not accept work from trackers.";
const REFUSED_ISSUES = "Not created on GitHub: issues are turned off for that repository.";
const REFUSED_DISCUSSIONS = "Not created on GitHub: discussions are turned off for that repository.";
const REFUSED_CATEGORY = "Not created on GitHub: that discussion category does not exist.";
const REAUTH = "Your GitHub sign-in has expired. Sign in to open.project with GitHub, then create the ticket again.";
const IN_PROGRESS = "creation of this ticket is in progress; it will be retried";

type IssueInput = { title: string; body: string; projectV2Ids?: string[] };

function ticket(over: Partial<ExternalTicket> = {}): ExternalTicket {
  return {
    id: "10001",
    key: "PHQ-12",
    url: BROWSE,
    projectKey: "PHQ",
    summary: "Fix login",
    description: "Steps to reproduce.",
    issueType: "Task",
    labels: [],
    statusName: "To Do",
    category: "todo",
    creatorId: "acc-1",
    creatorName: "Ada",
    ...over,
  };
}

function event(over: Partial<InboundEvent> = {}): InboundEvent {
  return { provider: "jira", kind: "created", externalId: "10001", actorId: "acc-1", eventKey: "evt-1", ...over };
}

function route(over: Partial<TrackerRoute> = {}): TrackerRoute {
  return {
    provider: "jira",
    project: "PHQ",
    kind: "issue",
    repository: "acme/widgets",
    githubProject: null,
    initialStatus: null,
    discussionCategory: null,
    requireLabel: null,
    issueTypes: null,
    allowPublic: false,
    syncStatus: false,
    syncComments: false,
    ...over,
  };
}

function repo(over: Partial<RepoInfo> = {}): RepoInfo {
  return {
    id: "R_1",
    owner: "acme",
    name: "widgets",
    nameWithOwner: "acme/widgets",
    visibility: "PRIVATE",
    defaultBranch: "main",
    archived: false,
    viewerPermission: "WRITE",
    hasDiscussionsEnabled: true,
    hasIssuesEnabled: true,
    ...over,
  };
}

function gate(over: Partial<RepoGateConfig> = {}): RepoGateConfig {
  return {
    repository: "acme/widgets",
    stagingBranch: "staging",
    mainBranch: "main",
    requiredChecks: [],
    changelogFile: null,
    versionFile: null,
    dependabotExempt: false,
    checkAppId: 15368,
    mainMergers: [],
    denyWrites: [],
    denyAutomation: false,
    ...over,
  };
}

function issue(number: number): IssueSummary {
  return {
    id: "I_1",
    number,
    title: "Fix login",
    state: "OPEN",
    url: `https://github.com/acme/widgets/issues/${number}`,
    labels: [],
    milestone: null,
    assignees: [],
    updatedAt: "2026-11-01T00:00:00Z",
    closedAt: null,
  };
}

function discussion(number: number): DiscussionSummary {
  return {
    id: `D_${number}`,
    number,
    title: "Fix login",
    url: `https://github.com/acme/widgets/discussions/${number}`,
    state: "OPEN",
    answered: false,
    category: { id: "DC_2", name: "Q&A", emoji: "", isAnswerable: true },
    author: null,
    updatedAt: "2026-11-01T00:00:00Z",
    commentCount: 0,
    hasPoll: false,
  };
}

function statusField(): ProjectField {
  return {
    id: "F_status",
    name: "Status",
    dataType: "SINGLE_SELECT",
    options: [
      { id: "O_todo", name: "Todo" },
      { id: "O_doing", name: "In progress" },
      { id: "O_done", name: "Done" },
    ],
  };
}

/** Acting gateways with only the named members; any other call throws "not implemented" (createFakeGateways). */
function gateways(parts: { repos?: object; issues?: object; discussions?: object; projects?: object }): ActingGateways {
  return createFakeGateways({
    repos: parts.repos as never,
    issues: parts.issues as never,
    discussions: parts.discussions as never,
    projects: parts.projects as never,
  });
}

function jira(t: ExternalTicket | null, opts: { failNotify?: boolean } = {}) {
  const seen = { comments: [] as string[], remotes: [] as { globalId: string; url: string; title: string }[] };
  const adapter: TrackerAdapter = {
    provider: "jira",
    canRead: true,
    verifyWebhook: () => true,
    parseWebhook: () => null,
    getTicket: async () => t,
    moveToCategory: async () => "unchanged",
    comment: async (_id, text) => {
      if (opts.failNotify) throw new TrackerError("refused", 503);
      seen.comments.push(text);
    },
    addRemoteLink: async (_id, link) => {
      if (opts.failNotify) throw new TrackerError("refused", 503);
      seen.remotes.push(link);
    },
    getComment: async () => null,
    selfAccountId: async () => null,
  };
  return { adapter, seen };
}

/** The generic bridge: its ticket cannot be read back, so creation works from the webhook's copy (B-a). */
function bridge() {
  const seen = { comments: [] as string[], remotes: [] as { globalId: string; url: string; title: string }[] };
  const adapter: TrackerAdapter = {
    provider: "bridge",
    canRead: false,
    verifyWebhook: () => true,
    parseWebhook: () => null,
    getTicket: async () => null,
    moveToCategory: async () => "unchanged",
    comment: async (_id, text) => {
      seen.comments.push(text);
    },
    addRemoteLink: async (_id, link) => {
      seen.remotes.push(link);
    },
    getComment: async () => null,
    selfAccountId: async () => null,
  };
  return { adapter, seen };
}

interface DepsOpts {
  routes?: TrackerRoute[];
  gates?: RepoGateConfig[];
  gateways?: ActingGateways;
  reauth?: boolean;
  onForUser?: (githubId: number) => void;
  linking?: TrackerDeps["linking"];
  log?: Logger;
}

function deps(store: MemoryStore, adapter: TrackerAdapter, o: DepsOpts = {}): TrackerDeps {
  return {
    store,
    adapters: adapter.provider === "bridge" ? { bridge: adapter } : { jira: adapter },
    routes: o.routes ?? [route()],
    repoGates: o.gates ?? [],
    publicUrl: "https://ops.example.com/",
    now: () => NOW,
    linking: o.linking ?? { jira: "oauth" },
    log: o.log,
    forUser: async (githubId) => {
      o.onForUser?.(githubId);
      if (o.reauth) throw Object.assign(new Error("expired"), { name: "ReauthRequired" });
      return o.gateways ?? createFakeGateways();
    },
  };
}

/** A GitHub user the store knows. Links and tracker accounts reference one, and the store refuses any other (R5-fk-tests). */
async function addUser(store: MemoryStore, githubId: number): Promise<void> {
  await store.upsertUser({
    githubId,
    login: `user-${githubId}`,
    tokens: { accessToken: "ghu_test", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
}

async function linkedStore(githubId = 42): Promise<MemoryStore> {
  const store = new MemoryStore(() => NOW);
  await addUser(store, githubId);
  await store.setTrackerAccount({ provider: "jira", externalAccountId: "acc-1", githubId, linkedAt: NOW });
  return store;
}

/** A reservation as creation stores it before the GitHub write: the GitHub ids are still null (R3-reserve). */
function reservedLink(over: Partial<TrackerLink> = {}): TrackerLink {
  return {
    id: trackerLinkId("jira", "10001"),
    provider: "jira",
    externalId: "10001",
    externalKey: "PHQ-12",
    externalUrl: BROWSE,
    githubKind: "issue",
    owner: "acme",
    repository: "acme/widgets",
    contentNodeId: null,
    itemNodeId: null,
    projectNodeId: null,
    syncStatus: false,
    createdBy: 42,
    createdAt: NOW,
    allowPublic: false,
    routeKey: "jira|PHQ|issue|acme/widgets|",
    ...over,
  };
}

function log() {
  return { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
}

describe("handleCreated: unlinked creators (C-link)", () => {
  it("an oauth creator gets the sign-in comment and a pending row, with no link code and no GitHub call", async () => {
    const store = new MemoryStore(() => NOW);
    const { adapter, seen } = jira(ticket());
    const onForUser = vi.fn();

    expect(await handleCreated(deps(store, adapter, { onForUser }), adapter, event())).toBe("pending");

    expect(onForUser).not.toHaveBeenCalled();
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
    expect(await store.listTrackerPending("jira", "acc-1")).toEqual(["10001"]);
    expect(seen.comments).toEqual([oauthLinkCommentText("jira", "https://ops.example.com/")]);
    expect(seen.comments[0]).toContain("https://ops.example.com/auth/github/login?tstart=jira");
    expect(seen.comments[0]).not.toContain("tlink=");
  });

  it("a bridge creator gets a code comment with the fixed name, and no pending row, since the bridge keeps nothing", async () => {
    const store = new MemoryStore(() => NOW);
    const { adapter, seen } = bridge();
    const given = ticket({ id: "bridge-7", key: "OPS-7", url: "https://tool.example.com/t/7", projectKey: "OPS", creatorName: "Ada" });
    const d = deps(store, adapter, { linking: { bridge: "code" }, routes: [route({ provider: "bridge", project: "OPS" })] });

    expect(await handleCreated(d, adapter, event({ provider: "bridge", externalId: "bridge-7" }), given)).toBe("pending");

    expect(await store.listTrackerPending("bridge", "acc-1")).toEqual([]);
    expect(seen.comments).toHaveLength(1);
    const code = decodeURIComponent(/tlink=(\S+)/.exec(seen.comments[0] ?? "")?.[1] ?? "");
    expect(await store.peekTrackerLinkCode(code)).toEqual({ provider: "bridge", externalAccountId: "acc-1", displayName: "a tracker user" });
    expect(seen.comments[0]).toContain("Once you are linked, send this ticket again from the tool so it can be created on GitHub.");
    expect(seen.comments[0]).not.toContain("Ada");
  });

  it("a tracker with no linking gets the not-set-up comment, and no pending row or code", async () => {
    const store = new MemoryStore(() => NOW);
    const { adapter, seen } = jira(ticket());

    expect(await handleCreated(deps(store, adapter, { linking: {} }), adapter, event())).toBe("refused");

    expect(await store.listTrackerPending("jira", "acc-1")).toEqual([]);
    expect(seen.comments).toEqual([noLinkingCommentText("jira")]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
  });
});

describe("handleCreated: issues", () => {
  it("creates an issue as the linked person, stores the link, and notifies", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event());

    expect(createIssue).toHaveBeenCalledWith("R_1", { title: "Fix login", body: BODY });
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      id: trackerLinkId("jira", "10001"),
      githubKind: "issue",
      owner: "acme",
      repository: "acme/widgets",
      contentNodeId: "I_1",
      itemNodeId: null,
      projectNodeId: null,
      externalKey: "PHQ-12",
      externalUrl: BROWSE,
      createdBy: 42,
      syncStatus: false,
      createdAt: NOW,
    });
    expect(seen.remotes).toEqual([{ globalId: "open.project:I_1", url: ISSUE_URL, title: "GitHub issue #7" }]);
    expect(seen.comments).toEqual([`Created on GitHub: ${ISSUE_URL}`]);
  });

  it("adds the issue to the board, takes its item id, and sets the route's initial status", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(8));
    const setStatus = vi.fn(async (_p: string, _i: string, _f: string, _o: string) => undefined);
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: {
        create: createIssue,
        getByNodeId: async () => ({ projectItems: [{ id: "PVTI_1", projectId: "P_1", projectTitle: "Board" }] }),
      },
      projects: {
        findProjectId: async () => "P_1",
        isPublic: async () => false,
        getProjectFields: async () => [statusField()],
        setStatus,
      },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 }, initialStatus: "In progress", syncStatus: true })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event());

    expect(createIssue).toHaveBeenCalledWith("R_1", { title: "Fix login", body: BODY, projectV2Ids: ["P_1"] });
    expect(setStatus).toHaveBeenCalledWith("P_1", "PVTI_1", "F_status", "O_doing");
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      githubKind: "issue",
      itemNodeId: "PVTI_1",
      projectNodeId: "P_1",
      syncStatus: true,
    });
  });

  it("R4-applied-status: a ticket already in progress is created on the board in progress, after the route's initial status", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket({ category: "in_progress" }));
    const setStatus = vi.fn(async (_p: string, _i: string, _f: string, _o: string) => undefined);
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: {
        create: async () => issue(8),
        getByNodeId: async () => ({ projectItems: [{ id: "PVTI_1", projectId: "P_1", projectTitle: "Board" }] }),
      },
      projects: { findProjectId: async () => "P_1", isPublic: async () => false, getProjectFields: async () => [statusField()], setStatus },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 }, initialStatus: "Todo", syncStatus: true })];

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event())).toBe("created");

    expect(setStatus.mock.calls).toEqual([
      ["P_1", "PVTI_1", "F_status", "O_todo"],
      ["P_1", "PVTI_1", "F_status", "O_doing"],
    ]);
  });

  it("R4-applied-status: a route without syncStatus keeps its initial status, whatever the ticket's category", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket({ category: "in_progress" }));
    const setStatus = vi.fn(async (_p: string, _i: string, _f: string, _o: string) => undefined);
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: {
        create: async () => issue(8),
        getByNodeId: async () => ({ projectItems: [{ id: "PVTI_1", projectId: "P_1", projectTitle: "Board" }] }),
      },
      projects: { findProjectId: async () => "P_1", isPublic: async () => false, getProjectFields: async () => [statusField()], setStatus },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 }, initialStatus: "Todo", syncStatus: false })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event());

    expect(setStatus.mock.calls).toEqual([["P_1", "PVTI_1", "F_status", "O_todo"]]);
  });

  it("keeps the issue and logs a warning when the initial status is not on the board", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const setStatus = vi.fn(async (_p: string, _i: string, _f: string, _o: string) => undefined);
    const logger = log();
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: {
        create: async () => issue(9),
        getByNodeId: async () => ({ projectItems: [{ id: "PVTI_2", projectId: "P_1", projectTitle: "Board" }] }),
      },
      projects: { findProjectId: async () => "P_1", isPublic: async () => false, getProjectFields: async () => [statusField()], setStatus },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 }, initialStatus: "Nope" })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes, log: logger }), adapter, event());

    expect(setStatus).not.toHaveBeenCalled();
    expect(await store.getTrackerLinkForExternal("jira", "10001")).not.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith({ provider: "jira", reason: "initial status: not on the board", status: null }, "tracker create");
  });

  it("keeps the issue when setting the initial status fails, and logs the error name only", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const logger = log();
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: {
        create: async () => issue(9),
        getByNodeId: async () => ({ projectItems: [{ id: "PVTI_2", projectId: "P_1", projectTitle: "Board" }] }),
      },
      projects: {
        findProjectId: async () => "P_1",
        isPublic: async () => false,
        getProjectFields: async () => [statusField()],
        setStatus: async () => {
          throw new GitHubRequestError(500, "boom");
        },
      },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 }, initialStatus: "Done" })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes, log: logger }), adapter, event());

    expect(await store.getTrackerLinkForExternal("jira", "10001")).not.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith({ provider: "jira", reason: "initial status: not applied", error: "GitHubRequestError" }, "tracker create");
  });

  it("F8-edge: a board read that fails after the issue exists keeps the link with no item id, and posts no refusal", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const logger = log();
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: {
        create: async () => issue(7),
        getByNodeId: async () => {
          throw new GitHubRequestError(403, "no");
        },
      },
      projects: { findProjectId: async () => "P_1", isPublic: async () => false },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 } })];

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes, log: logger }), adapter, event())).toBe("created");

    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      githubKind: "issue",
      contentNodeId: "I_1",
      itemNodeId: null,
      projectNodeId: "P_1",
    });
    expect(seen.comments).toEqual([`Created on GitHub: ${ISSUE_URL}`]);
    expect(logger.warn).toHaveBeenCalledWith({ provider: "jira", reason: "board item: not read", error: "GitHubRequestError" }, "tracker create");
  });

  it("F8-edge: a draft whose initial status write fails keeps its link, and posts no refusal", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const logger = log();
    const createDraft = vi.fn(async (_projectId: string, _title: string, _body: string) => ({
      id: "PVTI_9",
      status: null,
      content: { type: "DRAFT_ISSUE" as const, id: "DI_9", title: "Fix login", body: "" },
      assignees: [],
      fields: [],
    }));
    const gw = gateways({
      projects: {
        findProjectId: async () => "P_1",
        isPublic: async () => false,
        createDraft,
        getProjectFields: async () => [statusField()],
        setStatus: async () => {
          throw new GitHubRequestError(403, "no");
        },
      },
    });
    const routes = [route({ kind: "draft", repository: null, githubProject: { owner: "acme", number: 3 }, initialStatus: "In progress" })];

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes, log: logger }), adapter, event())).toBe("created");

    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      githubKind: "draft",
      contentNodeId: "DI_9",
      itemNodeId: "PVTI_9",
      projectNodeId: "P_1",
    });
    expect(seen.comments).toEqual(["Created as a draft on the GitHub project #3."]);
    expect(logger.warn).toHaveBeenCalledWith({ provider: "jira", reason: "initial status: not applied", error: "GitHubRequestError" }, "tracker create");
  });

  it("refuses a project the caller cannot see, with the access text and no creation", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(1));
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: { create: createIssue },
      projects: { findProjectId: async () => Promise.reject(new NotFoundError("Project acme#3")) },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 } })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event());

    expect(createIssue).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REFUSED_ACCESS]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
  });

  it("refuses a public project unless the route allows public targets", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(1));
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: { create: createIssue },
      projects: { findProjectId: async () => "P_1", isPublic: async () => true },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 } })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event());

    expect(createIssue).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REFUSED_PUBLIC]);
  });

  it("creates an issue on a public repository when the route allows public targets", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo({ visibility: "PUBLIC" }) }, issues: { create: createIssue } });

    await handleCreated(deps(store, adapter, { gateways: gw, routes: [route({ allowPublic: true })] }), adapter, event());

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ githubKind: "issue", contentNodeId: "I_1" });
    expect(seen.comments).toEqual([`Created on GitHub: ${ISSUE_URL}`]);
  });

  it("refuses when issues are turned off for the repository", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(1));
    const gw = gateways({ repos: { getRepo: async () => repo({ hasIssuesEnabled: false }) }, issues: { create: createIssue } });

    await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event());

    expect(createIssue).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REFUSED_ISSUES]);
  });

  it("refuses when the repository cannot be read by the creator, for not found and for 403 and 404", async () => {
    for (const failure of [new NotFoundError("acme/widgets"), new GitHubRequestError(403, "no"), new GitHubRequestError(404, "no")]) {
      const store = await linkedStore();
      const { adapter, seen } = jira(ticket());
      const gw = gateways({ repos: { getRepo: async () => Promise.reject(failure) } });

      await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event());

      expect(seen.comments).toEqual([REFUSED_ACCESS]);
    }
  });

  it("C-refuse: a 403 or 404 from GitHub on the issue create gives the access comment and no link", async () => {
    for (const failure of [new GitHubRequestError(403, "no"), new GitHubRequestError(404, "no")]) {
      const store = await linkedStore();
      const { adapter, seen } = jira(ticket());
      const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: async () => Promise.reject(failure) } });

      expect(await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).toBe("refused");

      expect(seen.comments).toEqual([REFUSED_ACCESS]);
      expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
    }
  });

  it("C-refuse: another error on the issue create propagates, so the outbox retries", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: async () => Promise.reject(new GitHubRequestError(500, "down")) } });

    await expect(handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).rejects.toThrow("down");
    expect(seen.comments).toEqual([]);
  });

  it("lets other repository errors propagate, so the outbox retries", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const gw = gateways({ repos: { getRepo: async () => Promise.reject(new GitHubRequestError(500, "down")) } });

    await expect(handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).rejects.toThrow("down");
  });

  it("refuses an automation-denied repository, matching the name case-insensitively, before any GitHub read", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(1));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    await handleCreated(deps(store, adapter, { gateways: gw, gates: [gate({ repository: "ACME/Widgets", denyAutomation: true })] }), adapter, event());

    expect(createIssue).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REFUSED_AUTOMATION]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
  });

  it("cleans the summary into the title: line breaks become spaces, at most 256 characters, empty falls back to the key", async () => {
    const cases: [string, string][] = [
      ["Line one\nLine two\r\nLine three", "Line one Line two Line three"],
      ["a".repeat(300), "a".repeat(256)],
      ["   \n  ", "PHQ-12"],
    ];
    for (const [summary, title] of cases) {
      const store = await linkedStore();
      const { adapter } = jira(ticket({ summary }));
      const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(1));
      const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

      await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event());

      expect(createIssue).toHaveBeenCalledWith("R_1", expect.objectContaining({ title }));
    }
  });

  it("cuts the body to 65000 characters, keeping the header", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket({ description: "x".repeat(70_000) }));
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(1));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event());

    const body = createIssue.mock.calls[0]?.[1]?.body ?? "";
    expect(body).toHaveLength(65_000);
    expect(body.startsWith(`Created from PHQ-12: ${BROWSE}\n\nxxx`)).toBe(true);
  });
});

describe("handleCreated: what the link keeps (C-bridge-store, C-route, C-drafts)", () => {
  it("C-bridge-store: a bridge link stores an empty externalUrl, and the creator's name is not stored", async () => {
    const store = new MemoryStore(() => NOW);
    await addUser(store, 42);
    await store.setTrackerAccount({ provider: "bridge", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
    const { adapter } = bridge();
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });
    const given = ticket({ id: "bridge-7", key: "OPS-7", url: "https://tool.example.com/t/7", projectKey: "OPS", creatorName: "Ada" });
    const d = deps(store, adapter, { gateways: gw, linking: { bridge: "code" }, routes: [route({ provider: "bridge", project: "OPS" })] });

    expect(await handleCreated(d, adapter, event({ provider: "bridge", externalId: "bridge-7" }), given)).toBe("created");

    expect(await store.getTrackerLinkForExternal("bridge", "bridge-7")).toMatchObject({ externalKey: "OPS-7", externalUrl: "", createdBy: 42 });
    expect(JSON.stringify(await store.getTrackerLinkForExternal("bridge", "bridge-7"))).not.toContain("Ada");
  });

  it("C-route: the link stores the route's allowPublic and its routeKey", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const gw = gateways({ repos: { getRepo: async () => repo({ visibility: "PUBLIC" }) }, issues: { create: async () => issue(7) } });

    await handleCreated(deps(store, adapter, { gateways: gw, routes: [route({ allowPublic: true })] }), adapter, event());

    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      allowPublic: true,
      routeKey: "jira|PHQ|issue|acme/widgets|",
    });
  });

  it("C-drafts: a repository gate that denies automation does not block a draft, which belongs to a project", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const createDraft = vi.fn(async (_projectId: string, _title: string, _body: string) => ({
      id: "PVTI_9",
      status: null,
      content: { type: "DRAFT_ISSUE" as const, id: "DI_9", title: "Fix login", body: "" },
      assignees: [],
      fields: [],
    }));
    const gw = gateways({ projects: { findProjectId: async () => "P_1", isPublic: async () => false, createDraft } });
    const routes = [route({ kind: "draft", repository: null, githubProject: { owner: "acme", number: 3 } })];

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes, gates: [gate({ denyAutomation: true })] }), adapter, event())).toBe("created");

    expect(createDraft).toHaveBeenCalledTimes(1);
  });
});

describe("handleCreated: discussions", () => {
  it("looks up the named category and creates the discussion", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const categories = vi.fn(async (_owner: string, _name: string) => [
      { id: "DC_1", name: "Ideas", emoji: "", isAnswerable: false },
      { id: "DC_2", name: "Q&A", emoji: "", isAnswerable: true },
    ]);
    const createDiscussion = vi.fn(async (_repoId: string, _input: { categoryId: string; title: string; body: string }) => discussion(4));
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      discussions: { enabled: async () => true, categories, create: createDiscussion },
    });

    await handleCreated(deps(store, adapter, { gateways: gw, routes: [route({ kind: "discussion", discussionCategory: "Q&A" })] }), adapter, event());

    expect(categories).toHaveBeenCalledWith("acme", "widgets");
    expect(createDiscussion).toHaveBeenCalledWith("R_1", { categoryId: "DC_2", title: "Fix login", body: BODY });
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      githubKind: "discussion",
      repository: "acme/widgets",
      contentNodeId: "D_4",
      itemNodeId: null,
      projectNodeId: null,
    });
    expect(seen.remotes).toEqual([{ globalId: "open.project:D_4", url: "https://github.com/acme/widgets/discussions/4", title: "GitHub discussion #4" }]);
    expect(seen.comments).toEqual(["Created on GitHub: https://github.com/acme/widgets/discussions/4"]);
  });

  it("refuses when discussions are turned off, with the discussions text", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const gw = gateways({ repos: { getRepo: async () => repo() }, discussions: { enabled: async () => false } });

    await handleCreated(deps(store, adapter, { gateways: gw, routes: [route({ kind: "discussion", discussionCategory: "Q&A" })] }), adapter, event());

    expect(seen.comments).toEqual([REFUSED_DISCUSSIONS]);
  });

  it("refuses a category that does not exist", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createDiscussion = vi.fn(async (_repoId: string, _input: { categoryId: string; title: string; body: string }) => discussion(4));
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      discussions: { enabled: async () => true, categories: async () => [], create: createDiscussion },
    });

    await handleCreated(deps(store, adapter, { gateways: gw, routes: [route({ kind: "discussion", discussionCategory: "Gone" })] }), adapter, event());

    expect(createDiscussion).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REFUSED_CATEGORY]);
  });

  it("refuses a public repository without allowPublic, and creates one with it", async () => {
    const publicRepo = gateways({ repos: { getRepo: async () => repo({ visibility: "PUBLIC" }) }, discussions: { enabled: async () => true } });
    const refusedStore = await linkedStore();
    const refused = jira(ticket());
    await handleCreated(deps(refusedStore, refused.adapter, { gateways: publicRepo, routes: [route({ kind: "discussion", discussionCategory: "Q&A" })] }), refused.adapter, event());
    expect(refused.seen.comments).toEqual([REFUSED_PUBLIC]);
    expect(await refusedStore.getTrackerLinkForExternal("jira", "10001")).toBeNull();

    const allowedStore = await linkedStore();
    const allowed = jira(ticket());
    const createDiscussion = vi.fn(async (_repoId: string, _input: { categoryId: string; title: string; body: string }) => discussion(5));
    const gw = gateways({
      repos: { getRepo: async () => repo({ visibility: "PUBLIC" }) },
      discussions: { enabled: async () => true, categories: async () => [{ id: "DC_2", name: "Q&A", emoji: "", isAnswerable: true }], create: createDiscussion },
    });
    await handleCreated(deps(allowedStore, allowed.adapter, { gateways: gw, routes: [route({ kind: "discussion", discussionCategory: "Q&A", allowPublic: true })] }), allowed.adapter, event());
    expect(createDiscussion).toHaveBeenCalledTimes(1);
    expect(await allowedStore.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ githubKind: "discussion" });
  });
});

describe("handleCreated: drafts", () => {
  it("creates a draft on the board and links its item and content ids", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createDraft = vi.fn(async (_projectId: string, _title: string, _body: string) => ({
      id: "PVTI_9",
      status: null,
      content: { type: "DRAFT_ISSUE" as const, id: "DI_9", title: "Fix login", body: "" },
      assignees: [],
      fields: [],
    }));
    const gw = gateways({ projects: { findProjectId: async () => "P_1", isPublic: async () => false, createDraft } });
    const routes = [route({ kind: "draft", repository: null, githubProject: { owner: "acme", number: 3 } })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event());

    expect(createDraft).toHaveBeenCalledWith("P_1", "Fix login", BODY);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      githubKind: "draft",
      repository: null,
      owner: "acme",
      contentNodeId: "DI_9",
      itemNodeId: "PVTI_9",
      projectNodeId: "P_1",
    });
    // A draft has no URL of its own, so it gets the comment and no remote link.
    expect(seen.comments).toEqual(["Created as a draft on the GitHub project #3."]);
    expect(seen.remotes).toEqual([]);
  });

  it("C-refuse: a 403 from GitHub on the draft create gives the access comment and no link", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const gw = gateways({
      projects: { findProjectId: async () => "P_1", isPublic: async () => false, createDraft: async () => Promise.reject(new GitHubRequestError(403, "no")) },
    });
    const routes = [route({ kind: "draft", repository: null, githubProject: { owner: "acme", number: 3 } })];

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event())).toBe("refused");

    expect(seen.comments).toEqual([REFUSED_ACCESS]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
  });

  it("refuses a public board without allowPublic, before creating the draft", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createDraft = vi.fn(async (_projectId: string, _title: string, _body: string) => ({ id: "x" }));
    const gw = gateways({ projects: { findProjectId: async () => "P_1", isPublic: async () => true, createDraft } });
    const routes = [route({ kind: "draft", repository: null, githubProject: { owner: "acme", number: 3 } })];

    await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event());

    expect(createDraft).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REFUSED_PUBLIC]);
  });
});

describe("handleCreated: no effect", () => {
  it("does nothing when no route matches", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const onForUser = vi.fn();
    const logger = log();

    await handleCreated(deps(store, adapter, { routes: [route({ project: "OPS" })], onForUser, log: logger }), adapter, event());

    expect(onForUser).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
    expect(logger.info).toHaveBeenCalledWith({ provider: "jira", reason: "no route" }, "tracker create skipped");
  });

  it("does nothing when the actor is not the ticket's creator", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const onForUser = vi.fn();

    await handleCreated(deps(store, adapter, { onForUser }), adapter, event({ actorId: "acc-2" }));

    expect(onForUser).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([]);
  });

  it("does nothing when the ticket is already linked", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });
    const d = deps(store, adapter, { gateways: gw });

    await handleCreated(d, adapter, event());
    await handleCreated(d, adapter, event());

    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("asks the creator to sign in again when their GitHub sign-in has expired, and writes nothing", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    await handleCreated(deps(store, adapter, { gateways: gw, reauth: true }), adapter, event());

    expect(createIssue).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REAUTH]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
  });

  it("sends no notify when another job stored the link first", async () => {
    const store = await linkedStore();
    store.createTrackerLink = async () => false;
    const { adapter, seen } = jira(ticket());
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: async () => issue(7) } });

    await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event());

    expect(seen.comments).toEqual([]);
    expect(seen.remotes).toEqual([]);
  });

  it("does not throw when the notify calls fail, and still leaves the link", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket(), { failNotify: true });
    const logger = log();
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: async () => issue(7) } });

    await expect(handleCreated(deps(store, adapter, { gateways: gw, log: logger }), adapter, event())).resolves.toBe("created");

    expect(await store.getTrackerLinkForExternal("jira", "10001")).not.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith({ provider: "jira", reason: "notify: remote link", status: 503 }, "tracker create");
    expect(logger.warn).toHaveBeenCalledWith({ provider: "jira", reason: "notify: comment", status: 503 }, "tracker create");
  });
});

describe("handleCreated: the reservation (R3-reserve)", () => {
  it("a refused pre-write check posts its comment and stores no link row, so no reservation is made", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const reserve = vi.spyOn(store, "createTrackerLink");
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: { create: async () => issue(1) },
      projects: { findProjectId: async () => Promise.reject(new NotFoundError("Project acme#3")) },
    });
    const routes = [route({ githubProject: { owner: "acme", number: 3 } })];

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes }), adapter, event())).toBe("refused");

    expect(reserve).not.toHaveBeenCalled();
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
    expect(seen.comments).toEqual([REFUSED_ACCESS]);
  });

  it("stores the reservation before the GitHub write, with no GitHub ids yet", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    let duringWrite: unknown = null;
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: {
        create: async () => {
          duringWrite = await store.getTrackerLinkForExternal("jira", "10001");
          return issue(7);
        },
      },
    });

    await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event());

    expect(duringWrite).toMatchObject({ githubKind: "issue", contentNodeId: null, itemNodeId: null, projectNodeId: null, createdAt: NOW });
  });

  it("R5-outcome: a server error on the write keeps the reservation, posts nothing, and rethrows so the outbox retries", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: { create: async () => Promise.reject(new GitHubRequestError(500, "down")) },
    });

    await expect(handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).rejects.toThrow("down");

    // GitHub may have created the item before the failure, so the reservation stays and no ids are stored (R5-outcome, D61).
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ createdAt: NOW, contentNodeId: null, itemNodeId: null });
    expect(seen.comments).toEqual([]);
  });

  it("R4-young: a young reservation with no GitHub ids throws the retry error, with no create call, and logs a warning", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const logger = log();
    await store.createTrackerLink(reservedLink({ createdAt: NOW - 60_000 }));
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    await expect(handleCreated(deps(store, adapter, { gateways: gw, log: logger }), adapter, event())).rejects.toMatchObject({
      name: "TrackerError",
      message: IN_PROGRESS,
    });

    expect(createIssue).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith({ provider: "jira", reason: "reservation in progress", status: null }, "tracker create");
  });

  it("an old reservation with no GitHub ids is stale: it is replaced, and the item is created", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    await store.createTrackerLink(reservedLink({ createdAt: NOW - 11 * 60_000 }));
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    expect(await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).toBe("created");

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ contentNodeId: "I_1", createdAt: NOW });
  });

  it("R4-young: a reservation six minutes old is past the five-minute window, so it is replaced and the item is created", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    await store.createTrackerLink(reservedLink({ createdAt: NOW - 6 * 60_000 }));
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    expect(await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).toBe("created");

    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("R4-young: a retry after the first attempt stored the link returns without creating", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });
    const d = deps(store, adapter, { gateways: gw });

    expect(await handleCreated(d, adapter, event())).toBe("created");
    expect(await handleCreated(d, adapter, event())).toBe("ignored");

    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("a failure to store the targets after the write does not throw, and a retry of the job creates nothing", async () => {
    const store = await linkedStore();
    store.setTrackerLinkTargets = async () => {
      throw new Error("database unavailable");
    };
    const { adapter, seen } = jira(ticket());
    const logger = log();
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });
    const d = deps(store, adapter, { gateways: gw, log: logger });

    expect(await handleCreated(d, adapter, event())).toBe("created");
    // The stored link has no GitHub ids, so it reads as a young reservation: the retry throws and creates nothing (R4-young).
    await expect(handleCreated(d, adapter, event())).rejects.toMatchObject({ message: IN_PROGRESS });

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(seen.comments).toEqual([`Created on GitHub: ${ISSUE_URL}`]);
    expect(logger.error).toHaveBeenCalledWith({ provider: "jira", reason: "link targets: not stored", error: "Error" }, "tracker create");
  });

  it("two concurrent creations of one ticket create one item: the second reservation is refused", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });
    const d = deps(store, adapter, { gateways: gw });

    const outcomes = await Promise.all([handleCreated(d, adapter, event()), handleCreated(d, adapter, event())]);

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(outcomes.sort()).toEqual(["created", "ignored"]);
  });
});

describe("handleCreated: a failed write (R5-outcome)", () => {
  it("a 422 from GitHub releases the reservation and rethrows, since GitHub created nothing", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: { create: async () => Promise.reject(new GitHubRequestError(422, "title is too long")) },
    });

    await expect(handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).rejects.toThrow("title is too long");

    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
    expect(seen.comments).toEqual([]);
  });

  it("a network error with no status keeps the reservation and rethrows, since the request may have reached GitHub", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: { create: async () => Promise.reject(new TypeError("fetch failed")) },
    });

    await expect(handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).rejects.toThrow("fetch failed");

    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ createdAt: NOW, contentNodeId: null });
    expect(seen.comments).toEqual([]);
  });

  it("a stale reservation that another attempt replaces first makes this attempt retry, and creates nothing", async () => {
    const store = await linkedStore();
    await store.createTrackerLink(reservedLink({ createdAt: NOW - 11 * 60_000 }));
    store.releaseTrackerReservation = async () => false;
    const { adapter } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({ repos: { getRepo: async () => repo() }, issues: { create: createIssue } });

    await expect(handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).rejects.toMatchObject({ message: IN_PROGRESS });

    expect(createIssue).not.toHaveBeenCalled();
  });
});

describe("handleCreated: the creator's sign-in gives a 401 (R5-reauth)", () => {
  it("a 401 on a read posts the sign-in comment, creates nothing, and does not retry", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const createIssue = vi.fn(async (_repoId: string, _input: IssueInput) => issue(7));
    const gw = gateways({
      repos: { getRepo: async () => Promise.reject(new GitHubRequestError(401, "bad credentials")) },
      issues: { create: createIssue },
    });

    expect(await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).toBe("refused");

    expect(createIssue).not.toHaveBeenCalled();
    expect(seen.comments).toEqual([REAUTH]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
  });

  it("a 401 on the write releases the reservation, posts the sign-in comment, and does not retry", async () => {
    const store = await linkedStore();
    const { adapter, seen } = jira(ticket());
    const gw = gateways({
      repos: { getRepo: async () => repo() },
      issues: { create: async () => Promise.reject(new GitHubRequestError(401, "bad credentials")) },
    });

    expect(await handleCreated(deps(store, adapter, { gateways: gw }), adapter, event())).toBe("refused");

    expect(seen.comments).toEqual([REAUTH]);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
  });
});

describe("handleCreated: the stored targets (R5-targets, R5-applied)", () => {
  const createDraft = async () => ({
    id: "PVTI_9",
    status: null,
    content: { type: "DRAFT_ISSUE" as const, id: "DI_9", title: "Fix login", body: "" },
    assignees: [],
    fields: [],
  });
  const draftRoute = (initialStatus: string | null) => [
    route({ kind: "draft", repository: null, githubProject: { owner: "acme", number: 3 }, initialStatus }),
  ];

  it("R5-applied: the content and project ids are stored before the board status is written, and the item id after it", async () => {
    const store = await linkedStore();
    const { adapter } = jira(ticket());
    let linkAtStatusWrite: TrackerLink | null = null;
    const gw = gateways({
      projects: {
        findProjectId: async () => "P_1",
        isPublic: async () => false,
        createDraft,
        getProjectFields: async () => [statusField()],
        setStatus: async () => {
          linkAtStatusWrite = await store.getTrackerLinkForExternal("jira", "10001");
        },
      },
    });

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes: draftRoute("In progress") }), adapter, event())).toBe("created");

    expect(linkAtStatusWrite).toMatchObject({ contentNodeId: "DI_9", projectNodeId: "P_1", itemNodeId: null });
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ contentNodeId: "DI_9", projectNodeId: "P_1", itemNodeId: "PVTI_9" });
  });

  it("R5-targets: a store write that fails twice is retried, and the link still ends with its item id", async () => {
    const store = await linkedStore();
    const stored = store.setTrackerLinkTargets.bind(store);
    let calls = 0;
    store.setTrackerLinkTargets = async (id, targets) => {
      calls += 1;
      if (calls <= 2) throw new Error("database unavailable");
      await stored(id, targets);
    };
    const { adapter } = jira(ticket());
    const gw = gateways({ projects: { findProjectId: async () => "P_1", isPublic: async () => false, createDraft } });

    expect(await handleCreated(deps(store, adapter, { gateways: gw, routes: draftRoute(null) }), adapter, event())).toBe("created");

    // The first step took three attempts, and the item id was stored on the first attempt of the last step.
    expect(calls).toBe(4);
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ contentNodeId: "DI_9", itemNodeId: "PVTI_9" });
  });
});

describe("handleCreated: a bind during the pending write (R5-requeue)", () => {
  it("a bind that lands between the account read and the pending write queues the ticket, with no sign-in comment", async () => {
    const store = new MemoryStore(() => NOW);
    await addUser(store, 42);
    const addPending = store.addTrackerPending.bind(store);
    store.addTrackerPending = async (p) => {
      // The creator links between handleCreated's account read and this write.
      await store.setTrackerAccount({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
      await addPending(p);
    };
    const enqueue = vi.spyOn(store, "enqueueEvent");
    const { adapter, seen } = jira(ticket());

    expect(await handleCreated(deps(store, adapter), adapter, event())).toBe("pending");

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ sinks: ["tracker-inbound"], now: NOW }));
    expect(await store.listTrackerPending("jira", "acc-1")).toEqual([]);
    expect(seen.comments).toEqual([]);
  });
});
