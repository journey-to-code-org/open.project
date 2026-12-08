import { GitHubRequestError, NotFoundError, type RepoGateConfig, type RepoInfo } from "@open-project/core";
import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore } from "@open-project/store";
import type { Logger } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { trackerLinkId } from "./link";
import { routeKeyOf } from "./routes";
import { handleStatusChange } from "./update";
import type {
  ExternalTicket,
  InboundEvent,
  StatusCategory,
  TrackerAdapter,
  TrackerDeps,
  TrackerLink,
  TrackerRoute,
} from "./types";

const NOW = 1_800_000_000_000;
const BROWSE = "https://acme.atlassian.net/browse/PHQ-12";

const STATUS_OPTIONS = [
  { id: "O_todo", name: "Todo" },
  { id: "O_doing", name: "In progress" },
  { id: "O_done", name: "Done" },
];

/** A board with two columns that both mean in progress, and the item sitting in the second (C-same). */
const REVIEW_OPTIONS = [
  { id: "O_todo", name: "Todo" },
  { id: "O_doing", name: "In progress" },
  { id: "O_review", name: "Review" },
  { id: "O_done", name: "Done" },
];

/** The route the link was made on. A status write needs it to be configured (D-route). */
const ROUTE: TrackerRoute = {
  provider: "jira",
  project: "PHQ",
  kind: "issue",
  repository: "acme/widgets",
  githubProject: { owner: "acme", number: 3 },
  initialStatus: null,
  discussionCategory: null,
  requireLabel: null,
  issueTypes: null,
  allowPublic: false,
  syncStatus: true,
  syncComments: false,
};

function link(over: Partial<TrackerLink> = {}): TrackerLink {
  return {
    id: trackerLinkId("jira", "10001"),
    provider: "jira",
    externalId: "10001",
    externalKey: "PHQ-12",
    externalUrl: BROWSE,
    githubKind: "issue",
    owner: "acme",
    repository: "acme/widgets",
    contentNodeId: "I_1",
    itemNodeId: "PVTI_1",
    projectNodeId: "P_1",
    syncStatus: true,
    createdBy: 42,
    createdAt: NOW,
    allowPublic: false,
    routeKey: routeKeyOf(ROUTE),
    ...over,
  };
}

function ticket(category: StatusCategory): ExternalTicket {
  return {
    id: "10001",
    key: "PHQ-12",
    url: BROWSE,
    projectKey: "PHQ",
    summary: "Fix login",
    description: "",
    issueType: "Task",
    labels: [],
    statusName: "In Progress",
    category,
    creatorId: "acc-1",
    creatorName: "Ada",
  };
}

function event(over: Partial<InboundEvent> = {}): InboundEvent {
  return { provider: "jira", kind: "status_changed", externalId: "10001", actorId: "acc-1", eventKey: "evt-2", ...over };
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

function repoInfo(visibility: RepoInfo["visibility"]): RepoInfo {
  return {
    id: "R_1",
    owner: "acme",
    name: "widgets",
    nameWithOwner: "acme/widgets",
    visibility,
    defaultBranch: "main",
    archived: false,
    viewerPermission: "WRITE",
    hasDiscussionsEnabled: true,
    hasIssuesEnabled: true,
  };
}

interface RunOpts {
  /** The stored link. Null stores none. */
  link?: TrackerLink | null;
  /** Whether the actor has a tracker account. */
  account?: boolean;
  category?: StatusCategory;
  /** The ticket cannot be read. */
  gone?: boolean;
  /** Whether the adapter can read a ticket back. The bridge cannot, so its ticket comes only with the event. */
  canRead?: boolean;
  /** The ticket the event carries (the bridge's copy). */
  given?: ExternalTicket;
  /** A pending row for the ticket: its creator has not linked yet. */
  pending?: boolean;
  options?: { id: string; name: string }[];
  /** The current item status option id, or null for none. */
  statusId?: string | null;
  /** Whether the board has a Status field. */
  statusField?: boolean;
  /** Whether the board is PUBLIC. Default false. */
  publicBoard?: boolean;
  /** The repository's visibility. Default PRIVATE. */
  repoVisibility?: RepoInfo["visibility"];
  /** The repository read fails with this error. */
  repoError?: Error;
  /** The configured routes. Default: the route the link was made on. */
  routes?: TrackerRoute[];
  getItemError?: Error;
  setStatusError?: Error;
  reauth?: boolean;
  gates?: RepoGateConfig[];
  log?: Logger;
}

/** A GitHub user the store knows. Links and tracker accounts reference one, and the store refuses any other (R5-fk-tests). */
async function addUser(store: MemoryStore, githubId: number): Promise<void> {
  await store.upsertUser({
    githubId,
    login: `user-${githubId}`,
    tokens: { accessToken: "ghu_test", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
}

/** The store, adapter, deps and fakes for one status event. */
async function setup(o: RunOpts = {}) {
  const store = new MemoryStore(() => NOW);
  await addUser(store, 42);
  if (o.account !== false) {
    await store.setTrackerAccount({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
  }
  if (o.link !== null) await store.createTrackerLink(o.link ?? link());
  if (o.pending) await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });

  const adapter: TrackerAdapter = {
    provider: "jira",
    canRead: o.canRead ?? true,
    verifyWebhook: () => true,
    parseWebhook: () => null,
    getTicket: async () => (o.gone ? null : ticket(o.category ?? "in_progress")),
    moveToCategory: async () => "unchanged",
    comment: async () => undefined,
    getComment: async () => null,
    addRemoteLink: async () => undefined,
    selfAccountId: async () => null,
  };

  const setStatus = vi.fn(async (_projectId: string, _itemId: string, _fieldId: string, _optionId: string) => {
    if (o.setStatusError) throw o.setStatusError;
  });
  const getRepo = vi.fn(async (_owner: string, _name: string) => {
    if (o.repoError) throw o.repoError;
    return repoInfo(o.repoVisibility ?? "PRIVATE");
  });
  const options = o.options ?? STATUS_OPTIONS;
  const gw = createFakeGateways({
    repos: { getRepo } as never,
    projects: {
      getProjectFields: async () =>
        o.statusField === false ? [] : [{ id: "F_status", name: "Status", dataType: "SINGLE_SELECT", options }],
      getItem: async () => {
        if (o.getItemError) throw o.getItemError;
        const statusId = o.statusId === undefined ? "O_todo" : o.statusId;
        const current = options.find((option) => option.id === statusId);
        return {
          id: "PVTI_1",
          status: statusId === null ? null : { id: statusId, name: current?.name ?? "x" },
          content: { type: "REDACTED" as const },
          assignees: [],
          fields: [],
          project: { id: "P_1", title: "Board", url: "https://github.com/orgs/acme/projects/3" },
        };
      },
      isPublic: async () => o.publicBoard ?? false,
      setStatus,
    } as never,
  });

  const onForUser = vi.fn();
  const deps: TrackerDeps = {
    store,
    adapters: { jira: adapter },
    routes: o.routes ?? [ROUTE],
    repoGates: o.gates ?? [],
    publicUrl: "https://ops.example.com",
    now: () => NOW,
    linking: { jira: "oauth" },
    log: o.log,
    forUser: async (githubId) => {
      onForUser(githubId);
      if (o.reauth) throw Object.assign(new Error("expired"), { name: "ReauthRequired" });
      return gw;
    },
  };
  return { store, adapter, deps, setStatus, onForUser, getRepo };
}

/** Runs one status event through the handler, and returns the parts it used. */
async function run(o: RunOpts = {}) {
  const parts = await setup(o);
  await handleStatusChange(parts.deps, parts.adapter, event(), o.given);
  return parts;
}

describe("handleStatusChange: nothing is written", () => {
  it("does nothing when the link does not sync status, and makes no GitHub call", async () => {
    const { setStatus, onForUser } = await run({ link: link({ syncStatus: false }) });
    expect(onForUser).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the actor has no tracker account", async () => {
    const { setStatus, onForUser } = await run({ account: false });
    expect(onForUser).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the link has no board", async () => {
    const { setStatus, onForUser } = await run({ link: link({ itemNodeId: null, projectNodeId: null }) });
    expect(onForUser).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the repository's gate denies automation", async () => {
    const { setStatus, onForUser } = await run({ gates: [gate({ denyAutomation: true })] });
    expect(onForUser).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the ticket is gone", async () => {
    const { setStatus, onForUser } = await run({ gone: true });
    expect(onForUser).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the board has no Status field", async () => {
    const { setStatus } = await run({ statusField: false });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when no option matches the ticket's category", async () => {
    const { setStatus } = await run({
      category: "done",
      options: [
        { id: "O_todo", name: "Todo" },
        { id: "O_doing", name: "In progress" },
      ],
    });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the same option is already set", async () => {
    const { setStatus } = await run({ category: "in_progress", statusId: "O_doing" });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the linked person's sign-in has expired", async () => {
    const { setStatus } = await run({ reauth: true });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the item cannot be read by the linked person", async () => {
    const { setStatus } = await run({ getItemError: new NotFoundError("PVTI_1") });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("does nothing when the repository cannot be read by the linked person, for not found and for 403", async () => {
    for (const failure of [new NotFoundError("acme/widgets"), new GitHubRequestError(403, "no")]) {
      const { setStatus } = await run({ repoError: failure, category: "done" });
      expect(setStatus).not.toHaveBeenCalled();
    }
  });

  it("C-route-live: does nothing when no configured route has the link's route key", async () => {
    const { setStatus, onForUser } = await run({ routes: [] });
    expect(onForUser).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("C-route-live: does nothing when the link has no route key, since no route can be checked", async () => {
    const { setStatus, onForUser } = await run({ link: link({ routeKey: null }) });
    expect(onForUser).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("C-public: does nothing when the board is PUBLIC and the link does not allow public targets", async () => {
    const { setStatus } = await run({ publicBoard: true, category: "in_progress", statusId: "O_todo" });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("R3-public-repo: does nothing when the repository is PUBLIC and the link does not allow public targets", async () => {
    const { setStatus, getRepo } = await run({ repoVisibility: "PUBLIC", category: "in_progress", statusId: "O_todo" });
    expect(getRepo).toHaveBeenCalledWith("acme", "widgets");
    expect(setStatus).not.toHaveBeenCalled();
  });
});

describe("handleStatusChange: a ticket with no link yet (R3-status, R4-wait)", () => {
  it("a pending creator's status event does nothing, and does not retry", async () => {
    const parts = await setup({ link: null, pending: true });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).resolves.toBeUndefined();

    expect(parts.onForUser).not.toHaveBeenCalled();
    expect(parts.setStatus).not.toHaveBeenCalled();
  });

  it("R4-wait: an unlinked routable ticket returns, with no error and no GitHub call", async () => {
    const parts = await setup({ link: null });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).resolves.toBeUndefined();

    expect(parts.onForUser).not.toHaveBeenCalled();
    expect(parts.setStatus).not.toHaveBeenCalled();
  });

  it("an unroutable ticket returns, with no error and no GitHub call", async () => {
    const parts = await setup({ link: null, routes: [] });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).resolves.toBeUndefined();

    expect(parts.onForUser).not.toHaveBeenCalled();
  });

  it("R4-wait: a bridge status event with no link returns without an error, whether or not the event carries the ticket", async () => {
    const withCopy = await setup({ link: null, canRead: false });
    await expect(handleStatusChange(withCopy.deps, withCopy.adapter, event(), ticket("in_progress"))).resolves.toBeUndefined();
    expect(withCopy.onForUser).not.toHaveBeenCalled();
    expect(withCopy.setStatus).not.toHaveBeenCalled();

    const withoutCopy = await setup({ link: null, canRead: false });
    await expect(handleStatusChange(withoutCopy.deps, withoutCopy.adapter, event())).resolves.toBeUndefined();
    expect(withoutCopy.onForUser).not.toHaveBeenCalled();
  });
});

describe("handleStatusChange: the write", () => {
  it("writes the option that matches the ticket's category, as the linked person", async () => {
    const { setStatus, onForUser } = await run({ category: "in_progress", statusId: "O_todo" });
    expect(onForUser).toHaveBeenCalledWith(42);
    expect(setStatus).toHaveBeenCalledWith("P_1", "PVTI_1", "F_status", "O_doing");
  });

  it("C-public: writes into a PUBLIC board when the link allows public targets", async () => {
    const { setStatus } = await run({ publicBoard: true, link: link({ allowPublic: true }), category: "in_progress", statusId: "O_todo" });
    expect(setStatus).toHaveBeenCalledWith("P_1", "PVTI_1", "F_status", "O_doing");
  });

  it("R3-public-repo: writes into a PUBLIC repository when the link allows public targets", async () => {
    const { setStatus } = await run({
      repoVisibility: "PUBLIC",
      link: link({ allowPublic: true }),
      category: "in_progress",
      statusId: "O_todo",
    });
    expect(setStatus).toHaveBeenCalledWith("P_1", "PVTI_1", "F_status", "O_doing");
  });

  it("C-same: a same-category move leaves the board option the team chose alone", async () => {
    const { setStatus } = await run({ category: "in_progress", statusId: "O_review", options: REVIEW_OPTIONS });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("C-same: a move to another category still writes", async () => {
    const { setStatus } = await run({ category: "done", statusId: "O_review", options: REVIEW_OPTIONS });
    expect(setStatus).toHaveBeenCalledWith("P_1", "PVTI_1", "F_status", "O_done");
  });

  it("returns without throwing when the linked person has no access to write", async () => {
    await expect(run({ category: "done", setStatusError: new NotFoundError("PVTI_1") })).resolves.toBeDefined();
    await expect(run({ category: "done", setStatusError: new GitHubRequestError(403, "no") })).resolves.toBeDefined();
  });

  it("throws on a server error, so the outbox retries", async () => {
    await expect(run({ category: "done", setStatusError: new GitHubRequestError(500, "boom") })).rejects.toThrow("boom");
  });
});

describe("handleStatusChange: a board link still being created (R5-status, R5-applied)", () => {
  const WAIT = "creation of this ticket is in progress; the status will be applied once it is stored";

  it("a board link with no item id, younger than five minutes, throws so the outbox retries, and writes nothing", async () => {
    const parts = await setup({ link: link({ itemNodeId: null, createdAt: NOW - 60_000 }) });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).rejects.toMatchObject({ name: "TrackerError", message: WAIT });

    expect(parts.onForUser).not.toHaveBeenCalled();
    expect(parts.setStatus).not.toHaveBeenCalled();
  });

  it("the same board link, older than five minutes, returns: its board read never succeeded", async () => {
    const parts = await setup({ link: link({ itemNodeId: null, createdAt: NOW - 6 * 60_000 }) });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).resolves.toBeUndefined();

    expect(parts.setStatus).not.toHaveBeenCalled();
  });

  it("a link with no board returns with no error, even when it is young", async () => {
    const parts = await setup({ link: link({ itemNodeId: null, projectNodeId: null, createdAt: NOW - 60_000 }) });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).resolves.toBeUndefined();

    expect(parts.setStatus).not.toHaveBeenCalled();
  });

  it("R5-applied: a status event during creation waits, and is applied once the item id is stored", async () => {
    const parts = await setup({ link: link({ itemNodeId: null, createdAt: NOW - 60_000 }), category: "done" });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).rejects.toMatchObject({ message: WAIT });
    await parts.store.setTrackerLinkTargets(trackerLinkId("jira", "10001"), { contentNodeId: "I_1", itemNodeId: "PVTI_1", projectNodeId: "P_1" });
    await handleStatusChange(parts.deps, parts.adapter, event());

    expect(parts.setStatus).toHaveBeenCalledWith("P_1", "PVTI_1", "F_status", "O_done");
  });
});

describe("handleStatusChange: the linked person's 401 (R5-reauth)", () => {
  it("a 401 on the item read skips the status with the sign-in reason, and throws nothing", async () => {
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const parts = await setup({ getItemError: new GitHubRequestError(401, "bad credentials"), log });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).resolves.toBeUndefined();

    expect(parts.setStatus).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith({ provider: "jira", reason: "creator must sign in again" }, "tracker status skipped");
  });

  it("a 401 on the status write skips with the sign-in reason, records nothing, and does not retry", async () => {
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const parts = await setup({ category: "done", setStatusError: new GitHubRequestError(401, "bad credentials"), log });

    await expect(handleStatusChange(parts.deps, parts.adapter, event())).resolves.toBeUndefined();

    await expect(parts.store.getTrackerLinkForExternal("jira", "10001")).resolves.toMatchObject({ lastCategory: null });
    expect(log.info).toHaveBeenCalledWith({ provider: "jira", reason: "creator must sign in again" }, "tracker status skipped");
  });
});

describe("handleStatusChange: the recorded category (R3-status)", () => {
  it("an item already in the ticket's category records that category on the link", async () => {
    const { store } = await run({ category: "in_progress", statusId: "O_doing" });
    expect(await store.getTrackerLink(trackerLinkId("jira", "10001"))).toMatchObject({ lastCategory: "in_progress" });
  });

  it("a same-category move on the board records the category, and leaves the option alone", async () => {
    const { store, setStatus } = await run({ category: "in_progress", statusId: "O_review", options: REVIEW_OPTIONS });
    expect(setStatus).not.toHaveBeenCalled();
    expect(await store.getTrackerLink(trackerLinkId("jira", "10001"))).toMatchObject({ lastCategory: "in_progress" });
  });
});
