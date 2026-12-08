import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { INBOUND_SINK, inboundFromJob, trackerInboundSink } from "./inbound";
import { TrackerError, type ExternalTicket, type TrackerAdapter, type TrackerDeps, type TrackerRoute } from "./types";

const NOW = 1_800_000_000_000;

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

function job(over: Partial<JobEvent> = {}): JobEvent {
  return {
    deliveryId: "evt-1",
    kind: "jira:created",
    subject: "tracker",
    action: "created",
    installationId: null,
    owner: null,
    nodeId: "10001",
    projectNodeId: null,
    contentNodeId: "acc-1",
    repositoryNodeId: null,
    headSha: null,
    ...over,
  };
}

function ticket(): ExternalTicket {
  return {
    id: "10001",
    key: "PHQ-12",
    url: "https://acme.atlassian.net/browse/PHQ-12",
    projectKey: "PHQ",
    summary: "Fix login",
    description: "",
    issueType: "Task",
    labels: [],
    statusName: "To Do",
    category: "todo",
    creatorId: "acc-1",
    creatorName: "Ada",
  };
}

interface AdapterOpts {
  /** The integration's own account id. */
  self?: string | null;
  selfThrows?: boolean;
}

function jiraAdapter(t: ExternalTicket | null, o: AdapterOpts = {}): TrackerAdapter {
  return {
    provider: "jira",
    canRead: true,
    verifyWebhook: () => true,
    parseWebhook: () => null,
    getTicket: async () => t,
    moveToCategory: async () => "unchanged",
    comment: async () => undefined,
    getComment: async () => null,
    addRemoteLink: async () => undefined,
    selfAccountId: async () => {
      if (o.selfThrows) throw new Error("no account");
      return o.self ?? null;
    },
  };
}

/** Acting gateways that can create the issue on the route's repository. */
function createdGateways() {
  return createFakeGateways({
    repos: { getRepo: async () => ({ id: "R_1", visibility: "PRIVATE", hasIssuesEnabled: true }) } as never,
    issues: { create: async () => ({ id: "I_1", number: 7, url: "https://github.com/acme/widgets/issues/7" }) } as never,
  });
}

/** A GitHub user the store knows. Links and tracker accounts reference one, and the store refuses any other (R5-fk-tests). */
async function addUser(store: MemoryStore, githubId: number): Promise<void> {
  await store.upsertUser({
    githubId,
    login: `user-${githubId}`,
    tokens: { accessToken: "ghu_test", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
}

function depsFor(store: MemoryStore, adapter: TrackerAdapter, extra: Partial<TrackerDeps> = {}): TrackerDeps {
  return {
    store,
    adapters: { jira: adapter },
    routes: [ROUTE],
    repoGates: [],
    publicUrl: "https://ops.example.com",
    now: () => NOW,
    linking: { jira: "oauth" },
    forUser: async () => createFakeGateways(),
    ...extra,
  };
}

describe("inboundFromJob", () => {
  it.each([
    ["jira:created", "jira", "created"],
    ["jira:status_changed", "jira", "status_changed"],
    ["linear:created", "linear", "created"],
    ["linear:status_changed", "linear", "status_changed"],
  ] as const)("reads %s back into its provider and kind", (kind, provider, inboundKind) => {
    expect(inboundFromJob(job({ kind }))).toEqual({
      provider,
      kind: inboundKind,
      externalId: "10001",
      actorId: "acc-1",
      eventKey: "evt-1",
    });
  });

  it("gives a null actor when the job names none", () => {
    expect(inboundFromJob(job({ contentNodeId: null }))?.actorId).toBeNull();
  });

  it("returns null for a kind that is not a tracker kind", () => {
    expect(inboundFromJob(job({ kind: "jira:deleted" }))).toBeNull();
    expect(inboundFromJob(job({ kind: "github:created" }))).toBeNull();
    expect(inboundFromJob(job({ kind: "jira:created " }))).toBeNull();
  });

  it("returns null when the subject is not tracker", () => {
    expect(inboundFromJob(job({ subject: "issue" }))).toBeNull();
  });

  it("returns null when the job has no node id, since the node id is the external id", () => {
    expect(inboundFromJob(job({ nodeId: null }))).toBeNull();
  });
});

describe("trackerInboundSink", () => {
  it("is named tracker-inbound", () => {
    const deps: TrackerDeps = { store: new MemoryStore(() => NOW), adapters: {}, routes: [], repoGates: [], publicUrl: "https://x", linking: {}, forUser: async () => createFakeGateways() };
    expect(trackerInboundSink(deps).name).toBe(INBOUND_SINK);
    expect(INBOUND_SINK).toBe("tracker-inbound");
  });

  it("throws a TrackerError when the provider has no adapter, so the outbox retries", async () => {
    const deps: TrackerDeps = { store: new MemoryStore(() => NOW), adapters: {}, routes: [], repoGates: [], publicUrl: "https://x", linking: {}, forUser: async () => createFakeGateways() };
    await expect(trackerInboundSink(deps).handle(job())).rejects.toBeInstanceOf(TrackerError);
  });

  it("logs and drops a job that is not a tracker job, without throwing", async () => {
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const deps: TrackerDeps = { store: new MemoryStore(() => NOW), adapters: {}, routes: [], repoGates: [], publicUrl: "https://x", linking: {}, log, forUser: async () => createFakeGateways() };
    await expect(trackerInboundSink(deps).handle(job({ subject: "issue" }))).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith({ reason: "not a tracker job" }, "tracker inbound skipped");
  });

  it("runs handleCreated for a created job, so the link appears", async () => {
    const store = new MemoryStore(() => NOW);
    await addUser(store, 42);
    await store.setTrackerAccount({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
    const deps = depsFor(store, jiraAdapter(ticket()), { forUser: async () => createdGateways() });

    await trackerInboundSink(deps).handle(job());

    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ githubKind: "issue", contentNodeId: "I_1", createdBy: 42 });
  });

  it("dispatches a status change with no link to nothing, without throwing", async () => {
    const store = new MemoryStore(() => NOW);
    const deps = depsFor(store, jiraAdapter(ticket()), { routes: [], forUser: async () => createFakeGateways() });
    await expect(trackerInboundSink(deps).handle(job({ kind: "jira:status_changed" }))).resolves.toBeUndefined();
  });

  it("C-selfcheck: drops a job whose actor is the integration's own account, without handling it", async () => {
    const store = new MemoryStore(() => NOW);
    await addUser(store, 42);
    await store.setTrackerAccount({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
    const forUser = vi.fn(async () => createdGateways());
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const deps = depsFor(store, jiraAdapter(ticket(), { self: "acc-1" }), { forUser, log });

    await expect(trackerInboundSink(deps).handle(job())).resolves.toBeUndefined();

    expect(forUser).not.toHaveBeenCalled();
    expect(await store.getTrackerLinkForExternal("jira", "10001")).toBeNull();
    expect(log.info).toHaveBeenCalledWith({ provider: "jira", reason: "own write" }, "tracker inbound skipped");
  });

  it("C-selfcheck: a job from someone else is handled even when the own-account lookup fails", async () => {
    const store = new MemoryStore(() => NOW);
    await addUser(store, 42);
    await store.setTrackerAccount({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
    const deps = depsFor(store, jiraAdapter(ticket(), { selfThrows: true }), { forUser: async () => createdGateways() });

    await trackerInboundSink(deps).handle(job());

    expect(await store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({ githubKind: "issue", createdBy: 42 });
  });
});
