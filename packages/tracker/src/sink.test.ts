import { GitHubRequestError, NotFoundError, type ActingGateways, type RepoGateConfig } from "@open-project/core";
import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore } from "@open-project/store";
import type { JobEvent, Logger } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { trackerLinkId } from "./link";
import { routeKeyOf } from "./routes";
import { deliverToTracker, trackerLinkIdFromName, trackerLinkSink } from "./sink";
import {
  TrackerError,
  type ExternalTicket,
  type StatusCategory,
  type TrackerAdapter,
  type TrackerDeps,
  type TrackerLink,
  type TrackerRoute,
} from "./types";

const NOW = 1_800_000_000_000;
const LINK_ID = trackerLinkId("jira", "10001");
const SECRET = "Secret launch plan";
const ISSUE_URL = "https://github.com/acme/widgets/issues/7";

/** The route the link was made on. Its key is what the link stores (D-route). */
const ROUTE: TrackerRoute = {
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
};

function link(over: Partial<TrackerLink> = {}): TrackerLink {
  return {
    id: LINK_ID,
    provider: "jira",
    externalId: "10001",
    externalKey: "PHQ-12",
    externalUrl: "https://acme.atlassian.net/browse/PHQ-12",
    githubKind: "issue",
    owner: "acme",
    repository: "acme/widgets",
    contentNodeId: "I_1",
    itemNodeId: null,
    projectNodeId: null,
    syncStatus: false,
    createdBy: 42,
    createdAt: NOW,
    routeKey: routeKeyOf(ROUTE),
    ...over,
  };
}

function ticket(category: StatusCategory): ExternalTicket {
  return {
    id: "10001",
    key: "PHQ-12",
    url: "https://acme.atlassian.net/browse/PHQ-12",
    projectKey: "PHQ",
    summary: SECRET,
    description: SECRET,
    issueType: "Task",
    labels: [],
    statusName: "In progress",
    category,
    creatorId: "acc-1",
    creatorName: "Ada",
  };
}

function job(over: Partial<JobEvent> = {}): JobEvent {
  return {
    deliveryId: "d-1",
    kind: "issue.closed",
    subject: "issue",
    action: "closed",
    installationId: null,
    owner: "acme",
    nodeId: "I_1",
    projectNodeId: null,
    contentNodeId: "I_1",
    repositoryNodeId: "R_1",
    headSha: null,
    ...over,
  };
}

/**
 * A tracker adapter that records every call. Each call's name lands in `calls`, so no call can be missed. A move that
 * changes the ticket shows in the next read, as a tracker would. `commentFailures` makes that many comments throw first.
 */
function trackerFake(opts: {
  before?: ExternalTicket | null;
  moved?: "changed" | "unchanged" | "missing";
  moveError?: Error;
  commentFailures?: number;
} = {}) {
  const calls: string[] = [];
  const moves: [string, StatusCategory][] = [];
  const comments: string[] = [];
  let current = opts.before === undefined ? ticket("in_progress") : opts.before;
  let failures = opts.commentFailures ?? 0;
  const adapter: TrackerAdapter = {
    provider: "jira",
    canRead: true,
    verifyWebhook: () => true,
    parseWebhook: () => null,
    getTicket: async () => {
      calls.push("getTicket");
      return current;
    },
    moveToCategory: async (id, category) => {
      calls.push("moveToCategory");
      moves.push([id, category]);
      if (opts.moveError) throw opts.moveError;
      const result = opts.moved ?? "changed";
      if (result === "changed" && current) current = { ...current, category };
      return result;
    },
    comment: async (_id, text) => {
      calls.push("comment");
      if (failures > 0) {
        failures -= 1;
        throw new TrackerError("refused", 503);
      }
      comments.push(text);
    },
    addRemoteLink: async () => {
      calls.push("addRemoteLink");
    },
    getComment: async () => null,
    selfAccountId: async () => null,
  };
  return { adapter, calls, moves, comments };
}

interface RunOpts {
  link?: TrackerLink | null;
  /** A store the caller seeded and keeps, for runs that follow one another. Its link and account are then the caller's. */
  store?: MemoryStore;
  /** Whether the creator still holds a tracker account. Default true. */
  account?: boolean;
  routes?: TrackerRoute[];
  adapter?: ReturnType<typeof trackerFake>;
  gateways?: ActingGateways;
  reauth?: boolean;
  onForUser?: (githubId: number) => void;
  log?: Logger;
  gates?: RepoGateConfig[];
}

/** A GitHub user the store knows. Links and tracker accounts reference one, and the store refuses any other (R5-fk-tests). */
async function addUser(store: MemoryStore, githubId: number): Promise<void> {
  await store.upsertUser({
    githubId,
    login: `user-${githubId}`,
    tokens: { accessToken: "ghu_test", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
}

/** A store with the creator's account (unless `account` is false) and the link (unless `link` is null). */
async function seeded(o: Pick<RunOpts, "link" | "account">): Promise<MemoryStore> {
  const store = new MemoryStore(() => NOW);
  await addUser(store, 42);
  if (o.account !== false) await store.setTrackerAccount({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
  if (o.link !== null) await store.createTrackerLink(o.link ?? link());
  return store;
}

async function deliver(o: RunOpts, event: JobEvent = job()) {
  const store = o.store ?? (await seeded(o));
  const tracker = o.adapter ?? trackerFake();
  const deps: TrackerDeps = {
    store,
    adapters: { jira: tracker.adapter },
    routes: o.routes ?? [ROUTE],
    repoGates: o.gates ?? [],
    publicUrl: "https://ops.example.com",
    now: () => NOW,
    linking: { jira: "oauth" },
    log: o.log,
    forUser: async (githubId) => {
      o.onForUser?.(githubId);
      if (o.reauth) throw Object.assign(new Error("expired"), { name: "ReauthRequired" });
      return o.gateways ?? createFakeGateways();
    },
  };
  const result = await deliverToTracker(deps, LINK_ID, event);
  return { result, tracker, store };
}

/** An issue read: the creator can see issue 7, closed or open. */
function issueGateways(state: "OPEN" | "CLOSED"): ActingGateways {
  return createFakeGateways({
    issues: {
      getByNodeId: async () => ({ id: "I_1", number: 7, title: SECRET, body: SECRET, state, url: ISSUE_URL }),
    } as never,
  });
}

/** A board item read: the creator can see it, on board P_1, with the given content and status. */
function itemGateways(content: object, status: string | null = "Doing", projectId = "P_1"): ActingGateways {
  return createFakeGateways({
    projects: {
      getItem: async () => ({
        id: "PVTI_1",
        status: status === null ? null : { id: "O_x", name: status },
        content,
        assignees: [],
        fields: [],
        project: { id: projectId, title: "Board", url: "https://github.com/orgs/acme/projects/3" },
      }),
    } as never,
  });
}

describe("deliverToTracker: issues", () => {
  it("moves a closed issue's ticket to done and posts exactly one closed comment, with the URL and no title", async () => {
    const { result, tracker } = await deliver({ gateways: issueGateways("CLOSED") });

    expect(result).toBe("sent");
    expect(tracker.moves).toEqual([["10001", "done"]]);
    expect(tracker.comments).toEqual([`GitHub issue #7 was closed: ${ISSUE_URL}`]);
    expect(JSON.stringify([tracker.calls, tracker.moves, tracker.comments])).not.toContain(SECRET);
  });

  it("returns already-in-that-category and posts nothing when the same event runs again", async () => {
    const tracker = trackerFake({ before: ticket("done") });
    const { result } = await deliver({ link: link({ lastCategory: "done" }), gateways: issueGateways("CLOSED"), adapter: tracker });

    expect(result).toEqual({ skipped: "already in that category" });
    expect(tracker.calls).toEqual(["getTicket"]);
    expect(tracker.comments).toEqual([]);
  });

  it("posts a reopened comment when an issue that was done is open again", async () => {
    const tracker = trackerFake({ before: ticket("done") });
    const { result } = await deliver(
      { link: link({ lastCategory: "done" }), gateways: issueGateways("OPEN"), adapter: tracker },
      job({ kind: "issue.reopened", action: "reopened" }),
    );

    expect(result).toBe("sent");
    expect(tracker.moves).toEqual([["10001", "todo"]]);
    expect(tracker.comments).toEqual([`GitHub issue #7 was reopened: ${ISSUE_URL}`]);
  });

  it("skips an issue the creator cannot read, with no tracker call at all", async () => {
    const gateways = createFakeGateways({ issues: { getByNodeId: async () => Promise.reject(new NotFoundError("I_1")) } as never });
    const { result, tracker } = await deliver({ gateways });

    expect(result).toEqual({ skipped: "creator cannot read the issue" });
    expect(tracker.calls).toEqual([]);
  });

  it("skips when the creator is forbidden the issue, with no tracker call", async () => {
    const gateways = createFakeGateways({ issues: { getByNodeId: async () => Promise.reject(new GitHubRequestError(403, "no")) } as never });
    const { result, tracker } = await deliver({ gateways });

    expect(result).toEqual({ skipped: "creator cannot read the issue" });
    expect(tracker.calls).toEqual([]);
  });
});

describe("deliverToTracker: boards", () => {
  it("moves the ticket for a draft but posts no comment", async () => {
    const draftLink = link({ githubKind: "draft", contentNodeId: "DI_9", itemNodeId: "PVTI_1", projectNodeId: "P_1", repository: null });
    const gateways = itemGateways({ type: "DRAFT_ISSUE", id: "DI_9", title: SECRET, body: SECRET }, "Doing");
    const tracker = trackerFake({ before: ticket("todo") });
    const { result } = await deliver({ link: draftLink, gateways, adapter: tracker });

    expect(result).toBe("sent");
    expect(tracker.moves).toEqual([["10001", "in_progress"]]);
    expect(tracker.comments).toEqual([]);
  });

  it("posts a merged comment for a merged pull request", async () => {
    const content = { type: "PULL_REQUEST", id: "PR_9", number: 9, title: SECRET, url: "https://github.com/acme/widgets/pull/9", state: "MERGED", repository: "acme/widgets" };
    const { result, tracker } = await deliver({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }), gateways: itemGateways(content, "Done") });

    expect(result).toBe("sent");
    expect(tracker.moves).toEqual([["10001", "done"]]);
    expect(tracker.comments).toEqual(["GitHub pull request #9 was merged: https://github.com/acme/widgets/pull/9"]);
  });

  it("posts a closed comment for a pull request closed without merging", async () => {
    const content = { type: "PULL_REQUEST", id: "PR_9", number: 9, title: SECRET, url: "https://github.com/acme/widgets/pull/9", state: "CLOSED", repository: "acme/widgets" };
    const { tracker } = await deliver({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }), gateways: itemGateways(content, null) });

    expect(tracker.comments).toEqual(["GitHub pull request #9 was closed: https://github.com/acme/widgets/pull/9"]);
  });

  it("uses the board status name for an open item", async () => {
    const content = { type: "ISSUE", id: "I_1", number: 7, title: SECRET, url: ISSUE_URL, state: "OPEN", repository: "acme/widgets" };
    const tracker = trackerFake({ before: ticket("todo") });
    await deliver({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }), gateways: itemGateways(content, "In review"), adapter: tracker });

    expect(tracker.moves).toEqual([["10001", "in_progress"]]);
  });

  it("skips a redacted item with no tracker call", async () => {
    const { result, tracker } = await deliver({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }), gateways: itemGateways({ type: "REDACTED" }) });

    expect(result).toEqual({ skipped: "redacted" });
    expect(tracker.calls).toEqual([]);
  });

  it("skips an item the creator cannot read, with no tracker call", async () => {
    const gateways = createFakeGateways({ projects: { getItem: async () => Promise.reject(new NotFoundError("PVTI_1")) } as never });
    const { result, tracker } = await deliver({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }), gateways });

    expect(result).toEqual({ skipped: "creator cannot read the item" });
    expect(tracker.calls).toEqual([]);
  });

  it("skips an item that has moved to another board", async () => {
    const content = { type: "DRAFT_ISSUE", id: "DI_9", title: SECRET, body: "" };
    const { result, tracker } = await deliver({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }), gateways: itemGateways(content, "Doing", "P_OTHER") });

    expect(result).toEqual({ skipped: "item is on another board" });
    expect(tracker.calls).toEqual([]);
  });
});

describe("deliverToTracker: discussions", () => {
  it("posts an answered comment for a discussion that was answered", async () => {
    const gateways = createFakeGateways({
      discussions: { getByNodeId: async () => ({ id: "D_4", number: 4, url: "https://github.com/acme/widgets/discussions/4", state: "OPEN", answered: true, title: SECRET }) } as never,
    });
    const { result, tracker } = await deliver({ link: link({ githubKind: "discussion", contentNodeId: "D_4" }), gateways });

    expect(result).toBe("sent");
    expect(tracker.moves).toEqual([["10001", "done"]]);
    expect(tracker.comments).toEqual(["GitHub discussion #4 was answered: https://github.com/acme/widgets/discussions/4"]);
  });

  it("posts a reopened comment when a discussion that was done is reopened", async () => {
    const tracker = trackerFake({ before: ticket("done") });
    const gateways = createFakeGateways({
      discussions: { getByNodeId: async () => ({ id: "D_4", number: 4, url: "https://github.com/acme/widgets/discussions/4", state: "OPEN", answered: false }) } as never,
    });
    const { result } = await deliver(
      { link: link({ githubKind: "discussion", contentNodeId: "D_4", lastCategory: "done" }), gateways, adapter: tracker },
      job({ subject: "discussion", action: "reopened" }),
    );

    expect(result).toBe("sent");
    expect(tracker.comments).toEqual(["GitHub discussion #4 was reopened: https://github.com/acme/widgets/discussions/4"]);
  });

  it("skips a discussion the creator cannot read", async () => {
    const gateways = createFakeGateways({ discussions: { getByNodeId: async () => null } as never });
    const { result, tracker } = await deliver({ link: link({ githubKind: "discussion", contentNodeId: "D_4" }), gateways });

    expect(result).toEqual({ skipped: "creator cannot read the discussion" });
    expect(tracker.calls).toEqual([]);
  });
});

describe("deliverToTracker: status from GitHub (C-status, C-comment)", () => {
  it("an open issue with no board status and no reopened action does nothing, with no tracker call", async () => {
    const { result, tracker } = await deliver({ gateways: issueGateways("OPEN") }, job({ kind: "issue.edited", action: "edited" }));

    expect(result).toEqual({ skipped: "no status to follow" });
    expect(tracker.calls).toEqual([]);
  });

  it("a ticket already done in the tracker is not moved again, but its closing comment is still posted once", async () => {
    const { result, tracker } = await deliver({ gateways: issueGateways("CLOSED"), adapter: trackerFake({ before: ticket("done") }) });

    expect(result).toBe("sent");
    expect(tracker.moves).toEqual([]);
    expect(tracker.comments).toEqual([`GitHub issue #7 was closed: ${ISSUE_URL}`]);
  });

  it("a comment that fails once is posted on the next run, with no second move", async () => {
    const store = await seeded({});
    const tracker = trackerFake({ before: ticket("todo"), commentFailures: 1 });

    await expect(deliver({ store, gateways: issueGateways("CLOSED"), adapter: tracker })).rejects.toThrow(TrackerError);
    expect(await store.getTrackerLink(LINK_ID)).toMatchObject({ lastCategory: null });

    const second = await deliver({ store, gateways: issueGateways("CLOSED"), adapter: tracker });

    expect(second.result).toBe("sent");
    expect(tracker.moves).toEqual([["10001", "done"]]);
    expect(tracker.comments).toEqual([`GitHub issue #7 was closed: ${ISSUE_URL}`]);
    expect(await store.getTrackerLink(LINK_ID)).toMatchObject({ lastCategory: "done" });
  });
});

describe("deliverToTracker: when nothing is sent", () => {
  it("skips a link that has been removed", async () => {
    const onForUser = vi.fn();
    const { result } = await deliver({ link: null, onForUser });
    expect(result).toEqual({ skipped: "link removed" });
    expect(onForUser).not.toHaveBeenCalled();
  });

  it("skips an event that is not about a board item, issue or discussion", async () => {
    const onForUser = vi.fn();
    const { result } = await deliver({ onForUser }, job({ subject: "pull_request" }));
    expect(result).toEqual({ skipped: "subject not tracked" });
    expect(onForUser).not.toHaveBeenCalled();
  });

  it("asks the creator to sign in again when their sign-in has expired, with no tracker call", async () => {
    const { result, tracker } = await deliver({ reauth: true });
    expect(result).toEqual({ skipped: "creator must sign in again" });
    expect(tracker.calls).toEqual([]);
  });

  it("skips a missing ticket without a comment or an error", async () => {
    const tracker = trackerFake({ before: null });
    const { result } = await deliver({ gateways: issueGateways("CLOSED"), adapter: tracker });
    expect(result).toEqual({ skipped: "ticket is gone" });
    expect(tracker.comments).toEqual([]);
    expect(tracker.moves).toEqual([]);
  });

  it("skips when the ticket went missing during the move, without a comment", async () => {
    const tracker = trackerFake({ moved: "missing" });
    const { result } = await deliver({ gateways: issueGateways("CLOSED"), adapter: tracker });
    expect(result).toEqual({ skipped: "ticket is gone" });
    expect(tracker.comments).toEqual([]);
  });

  it("lets a tracker error from the move propagate, so the outbox retries", async () => {
    const tracker = trackerFake({ moveError: new TrackerError("no transition", 400) });
    await expect(deliver({ gateways: issueGateways("CLOSED"), adapter: tracker })).rejects.toThrow(TrackerError);
  });

  it("C-unlink: a creator who no longer holds an account for the tracker gets no writes", async () => {
    const { result, tracker } = await deliver({ account: false, gateways: issueGateways("CLOSED") });

    expect(result).toEqual({ skipped: "creator no longer linked" });
    expect(tracker.calls).toEqual([]);
  });

  it("C-route-live: a link whose route is no longer configured gets no writes", async () => {
    const { result, tracker } = await deliver({ routes: [], gateways: issueGateways("CLOSED") });

    expect(result).toEqual({ skipped: "route no longer configured" });
    expect(tracker.calls).toEqual([]);
  });

  it("C-route-live: a link with no route key gets no writes, since no route can be checked", async () => {
    const { result, tracker } = await deliver({ link: link({ routeKey: null }), gateways: issueGateways("CLOSED") });

    expect(result).toEqual({ skipped: "route no longer configured" });
    expect(tracker.calls).toEqual([]);
  });
});

describe("deliverToTracker: the claim and the reopened comment (R3-sink)", () => {
  it("a board move off done on an open issue, with the edited action, posts nothing and records the category", async () => {
    const store = await seeded({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1", lastCategory: "done" }) });
    const content = { type: "ISSUE", id: "I_1", number: 7, title: SECRET, url: ISSUE_URL, state: "OPEN", repository: "acme/widgets" };
    const tracker = trackerFake({ before: ticket("done") });

    const { result } = await deliver(
      { store, gateways: itemGateways(content, "In progress"), adapter: tracker },
      job({ kind: "projects_v2_item.edited", subject: "project_item", action: "edited", nodeId: "PVTI_1" }),
    );

    expect(result).toBe("sent");
    expect(tracker.moves).toEqual([["10001", "in_progress"]]);
    expect(tracker.comments).toEqual([]);
    expect(await store.getTrackerLink(LINK_ID)).toMatchObject({ lastCategory: "in_progress" });
  });

  it("a move that throws gives the claim back, so the retry moves and posts the comment", async () => {
    const store = await seeded({});
    const failing = trackerFake({ before: ticket("todo"), moveError: new TrackerError("no transition", 400) });

    await expect(deliver({ store, gateways: issueGateways("CLOSED"), adapter: failing })).rejects.toThrow(TrackerError);
    expect(await store.getTrackerLink(LINK_ID)).toMatchObject({ lastCategory: null });

    const retry = trackerFake({ before: ticket("todo") });
    expect((await deliver({ store, gateways: issueGateways("CLOSED"), adapter: retry })).result).toBe("sent");
    expect(retry.moves).toEqual([["10001", "done"]]);
    expect(retry.comments).toEqual([`GitHub issue #7 was closed: ${ISSUE_URL}`]);
  });

  it("two concurrent sends for one link post exactly one closing comment, and the loser is skipped", async () => {
    const store = await seeded({});
    const claim = store.claimTrackerLinkCategory.bind(store);
    let claims = 0;
    store.claimTrackerLinkCategory = async (id, from, to) => {
      claims += 1;
      return claims === 1 ? claim(id, from, to) : false;
    };
    const first = trackerFake({ before: ticket("todo") });
    const second = trackerFake({ before: ticket("todo") });

    const [a, b] = await Promise.all([
      deliver({ store, gateways: issueGateways("CLOSED"), adapter: first }),
      deliver({ store, gateways: issueGateways("CLOSED"), adapter: second }),
    ]);

    expect([a.result, b.result]).toContainEqual("sent");
    expect([a.result, b.result]).toContainEqual({ skipped: "another send is recording this change" });
    expect([...first.comments, ...second.comments]).toEqual([`GitHub issue #7 was closed: ${ISSUE_URL}`]);
  });
});

/** A repository gate with the named flag set (the rest take their defaults). */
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

describe("deliverToTracker: the R5 fixes (gate, sign-in, release)", () => {
  it("R5-gate: a repository that denies automation gets no tracker call and no GitHub read", async () => {
    const onForUser = vi.fn();
    const { result, tracker } = await deliver({
      link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }),
      gates: [gate({ denyAutomation: true })],
      gateways: itemGateways({ type: "ISSUE", number: 7, url: ISSUE_URL, state: "CLOSED" }, "Done"),
      onForUser,
    });

    expect(result).toEqual({ skipped: "automation denied" });
    expect(onForUser).not.toHaveBeenCalled();
    expect(tracker.calls).toEqual([]);
  });

  it("R5-reauth: a 401 from the creator's GitHub read returns the sign-in skip, with no tracker call", async () => {
    const gw = createFakeGateways({ projects: { getItem: async () => Promise.reject(new GitHubRequestError(401, "bad credentials")) } as never });

    const { result, tracker } = await deliver({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }), gateways: gw });

    expect(result).toEqual({ skipped: "creator must sign in again" });
    expect(tracker.calls).toEqual([]);
  });

  it("R5-release: a claim that cannot be given back does not replace the error that failed the move, and is logged by name", async () => {
    const store = await seeded({ link: link({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }) });
    const claim = store.claimTrackerLinkCategory.bind(store);
    let claims = 0;
    store.claimTrackerLinkCategory = async (id, from, to) => {
      claims += 1;
      // The first call is the claim; the second is the give-back that fails.
      if (claims === 2) throw new Error("database unavailable");
      return claim(id, from, to);
    };
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const gateways = itemGateways({ type: "ISSUE", number: 7, url: ISSUE_URL, state: "CLOSED" }, "Done");

    await expect(deliver({ store, adapter: trackerFake({ moveError: new TrackerError("the tracker is down", 503) }), gateways, log })).rejects.toThrow(
      "the tracker is down",
    );

    expect(log.warn).toHaveBeenCalledWith({ provider: "jira", reason: "claim not given back", error: "Error" }, "tracker link");
  });
});

describe("trackerLinkSink and the sink name", () => {
  it("is named tracker:<linkId> and logs only the skip reason", async () => {
    const store = new MemoryStore(() => NOW);
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const deps: TrackerDeps = {
      store,
      adapters: {},
      routes: [],
      repoGates: [],
      publicUrl: "https://ops.example.com",
      linking: {},
      log,
      forUser: async () => createFakeGateways(),
    };
    const sink = trackerLinkSink(deps, LINK_ID);

    expect(sink.name).toBe(`tracker:${LINK_ID}`);
    await sink.handle(job());
    expect(log.info).toHaveBeenCalledWith({ reason: "link removed" }, "tracker link skipped");
  });

  it("reads a link id back from a sink name, and nothing else", () => {
    expect(trackerLinkIdFromName(`tracker:${LINK_ID}`)).toBe(LINK_ID);
    expect(trackerLinkIdFromName("tracker:xyz")).toBeNull();
    expect(trackerLinkIdFromName(`other:${LINK_ID}`)).toBeNull();
    expect(trackerLinkIdFromName("tracker-inbound")).toBeNull();
    expect(trackerLinkIdFromName(`tracker:${LINK_ID.toUpperCase()}`)).toBeNull();
  });
});
