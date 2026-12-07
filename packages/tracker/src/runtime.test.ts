import { createFakeGateways } from "@open-project/core/testing";
import { MemoryStore, type TrackerLink } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { INBOUND_SINK } from "./inbound";
import { LINK_CODE_TTL_MS, trackerLinkId } from "./link";
import { createTracker } from "./runtime";
import { TrackerError, type TrackerAdapter, type TrackerDeps } from "./types";

const REBIND = "That tracker account is already linked to another GitHub account.";

const NOW = 1_800_000_000_000;
const ISSUE_LINK_ID = trackerLinkId("jira", "10001");
const HEX64 = "a".repeat(64);

function adapter(provider: "jira" | "linear"): TrackerAdapter {
  return {
    provider,
    canRead: true,
    verifyWebhook: () => true,
    parseWebhook: () => null,
    getTicket: async () => null,
    moveToCategory: async () => "unchanged",
    comment: async () => undefined,
    getComment: async () => null,
    addRemoteLink: async () => undefined,
    selfAccountId: async () => null,
  };
}

/** The store and runtime for one test. `clock.at` is the time the tracker sees, which a test may move (R4-requeue-key). */
async function setup(adapters: TrackerDeps["adapters"] = { jira: adapter("jira") }, clock = { at: NOW }) {
  const store = new MemoryStore(() => clock.at);
  // The GitHub users the tests link. The store refuses an account or a link for a user it does not know (R5-fk-tests).
  for (const githubId of [42, 43]) {
    await store.upsertUser({
      githubId,
      login: `user-${githubId}`,
      tokens: { accessToken: "ghu_test", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
    });
  }
  const deps: TrackerDeps = {
    store,
    adapters,
    routes: [],
    repoGates: [],
    publicUrl: "https://ops.example.com",
    now: () => clock.at,
    linking: { jira: "oauth" },
    forUser: async () => createFakeGateways(),
  };
  return { store, deps, runtime: createTracker(deps), clock };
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
    contentNodeId: null,
    repositoryNodeId: null,
    headSha: null,
    ...over,
  };
}

function issueLink(over: Partial<TrackerLink> = {}): TrackerLink {
  return {
    id: ISSUE_LINK_ID,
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
    ...over,
  };
}

describe("createTracker: providers and sinks", () => {
  it("lists the providers that have an adapter, jira before linear", async () => {
    expect(createTracker({ ...(await setup()).deps, adapters: { linear: adapter("linear"), jira: adapter("jira") } }).providers).toEqual(["jira", "linear"]);
    expect(createTracker({ ...(await setup()).deps, adapters: { linear: adapter("linear") } }).providers).toEqual(["linear"]);
    expect(createTracker({ ...(await setup()).deps, adapters: {} }).providers).toEqual([]);
  });

  it("names the inbound sink tracker-inbound and returns it for that name only", async () => {
    const { runtime } = await setup();
    expect(runtime.inboundSink.name).toBe(INBOUND_SINK);
    expect(runtime.sinkFor(INBOUND_SINK)).toBe(runtime.inboundSink);
  });

  it("returns a link sink for tracker:<64 hex>, and null for anything else", async () => {
    const { runtime } = await setup();
    expect(runtime.sinkFor(`tracker:${HEX64}`)?.name).toBe(`tracker:${HEX64}`);
    expect(runtime.sinkFor("nonsense")).toBeNull();
    expect(runtime.sinkFor("tracker:short")).toBeNull();
  });

  it("names the links an issue event concerns, and nothing for an unrelated event", async () => {
    const { store, runtime } = await setup();
    await store.createTrackerLink(issueLink());

    expect(await runtime.sinkNames(job({ nodeId: "I_1" }))).toEqual([`tracker:${ISSUE_LINK_ID}`]);
    expect(await runtime.sinkNames(job({ nodeId: "I_999" }))).toEqual([]);
  });

  it("matches a link through the event's content node id too, once per link", async () => {
    const { store, runtime } = await setup();
    await store.createTrackerLink(issueLink({ itemNodeId: "PVTI_1", projectNodeId: "P_1" }));

    expect(await runtime.sinkNames(job({ nodeId: "PVTI_1", contentNodeId: "I_1", subject: "project_item" }))).toEqual([
      `tracker:${ISSUE_LINK_ID}`,
    ]);
  });

  it("names nothing for a subject that is not a board item, issue or discussion", async () => {
    const { store, runtime } = await setup();
    await store.createTrackerLink(issueLink());
    expect(await runtime.sinkNames(job({ subject: "pull_request", nodeId: "I_1" }))).toEqual([]);
  });
});

describe("createTracker: a person linking again (R5-requeue)", () => {
  it("a same-user re-link at a later time keys the requeue on the stored link time, so the parked ticket is queued once", async () => {
    const { store, runtime, clock } = await setup();
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 0 });

    // A ticket parked for the account, then the same person links again a minute later.
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });
    clock.at = NOW + 60_000;
    const enqueue = vi.spyOn(store, "enqueueEvent");
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 1 });

    // The store keeps the first link time, and the job is keyed on it (R5-requeue).
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ now: NOW }));
    expect(await store.getTrackerAccount("jira", "acc-1")).toEqual({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });

    // The same ticket parked again, and the person links again: the same key, so no second job is queued.
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });
    clock.at = NOW + 120_000;
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 0 });
    expect(await store.listTrackerPending("jira", "acc-1")).toEqual([]);
  });
});

describe("createTracker: linking", () => {
  it("links the account on a valid code, and requeues each pending ticket once", async () => {
    const { store, runtime } = await setup();
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });
    await store.addTrackerPending({ provider: "jira", externalId: "10002", accountId: "acc-1", now: NOW });
    const code = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);

    expect(await runtime.confirmLink(42, code)).toEqual({ provider: "jira", requeued: 2 });
    expect(await store.listTrackerPending("jira", "acc-1")).toEqual([]);

    expect(await store.getTrackerAccount("jira", "acc-1")).toEqual({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
    const jobs = await store.claimJobs({ limit: 10, now: NOW, leaseMs: 60_000, sink: INBOUND_SINK });
    expect(jobs.map((j) => j.event.nodeId).sort()).toEqual(["10001", "10002"]);
    expect(jobs[0]?.event).toMatchObject({ kind: "jira:created", subject: "tracker", action: "created", contentNodeId: "acc-1" });
  });

  it("returns null for a code that was already used", async () => {
    const { store, runtime } = await setup();
    const code = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);
    await runtime.confirmLink(42, code);

    expect(await runtime.confirmLink(42, code)).toBeNull();
  });

  it("peeks at a code without consuming it", async () => {
    const { store, runtime } = await setup();
    const code = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);

    expect(await runtime.peekLink(code)).toEqual({ provider: "jira", displayName: "Ada" });
    expect(await runtime.peekLink(code)).toEqual({ provider: "jira", displayName: "Ada" });
    expect(await runtime.confirmLink(42, code)).toEqual({ provider: "jira", requeued: 0 });
  });

  it("shows the linked accounts for a person and removes one tracker's links on unlink", async () => {
    const { store, runtime } = await setup();
    const code = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);
    await runtime.confirmLink(42, code);

    expect(await runtime.accountsFor(42)).toEqual([{ provider: "jira", linkedAt: NOW }]);
    expect(await runtime.unlink(42, "jira")).toBe(1);
    expect(await runtime.accountsFor(42)).toEqual([]);
  });

  it("returns null when peeking at a code that was never issued", async () => {
    const { runtime } = await setup();
    expect(await runtime.peekLink("not-a-code")).toBeNull();
  });

  it("C-rebind: a second GitHub person cannot take an account, and the first link is unchanged", async () => {
    const { store, runtime } = await setup();
    const first = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);
    await runtime.confirmLink(42, first);
    const second = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);

    const failure: unknown = await runtime.confirmLink(43, second).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(TrackerError);
    expect(failure).toMatchObject({ status: 409, message: REBIND });
    expect(await store.getTrackerAccount("jira", "acc-1")).toEqual({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
  });

  it("C-rebind: the owner of an account may link it again", async () => {
    const { store, runtime } = await setup();
    const first = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);
    await runtime.confirmLink(42, first);
    const again = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);

    expect(await runtime.confirmLink(42, again)).toEqual({ provider: "jira", requeued: 0 });
  });

  it("C-identity: linkWithIdentity links the account, requeues its pending tickets once, and refuses a rebind", async () => {
    const { store, runtime } = await setup();
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });

    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 1 });

    expect(await store.getTrackerAccount("jira", "acc-1")).toEqual({ provider: "jira", externalAccountId: "acc-1", githubId: 42, linkedAt: NOW });
    const jobs = await store.claimJobs({ limit: 10, now: NOW, leaseMs: 60_000, sink: INBOUND_SINK });
    expect(jobs.map((j) => j.event.nodeId)).toEqual(["10001"]);
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 0 });

    const failure: unknown = await runtime.linkWithIdentity(43, { provider: "jira", externalAccountId: "acc-1" }).catch((err: unknown) => err);
    expect(failure).toMatchObject({ status: 409, message: REBIND });
  });

  it("C-requeue: a store error part way through the requeue puts the ids not yet queued back as pending", async () => {
    const { store, runtime } = await setup();
    for (const id of ["10001", "10002", "10003"]) {
      await store.addTrackerPending({ provider: "jira", externalId: id, accountId: "acc-1", now: NOW });
    }
    const code = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);
    const enqueue = store.enqueueEvent.bind(store);
    let calls = 0;
    store.enqueueEvent = async (input) => {
      calls += 1;
      if (calls === 2) throw new Error("database unavailable");
      return enqueue(input);
    };

    await expect(runtime.confirmLink(42, code)).rejects.toThrow("database unavailable");

    expect(await store.listTrackerPending("jira", "acc-1")).toEqual(["10002", "10003"]);
  });

  it("C-cancel: cancelLink spends the code, so a second confirm returns null and nothing is linked", async () => {
    const { store, runtime } = await setup();
    const code = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);

    await runtime.cancelLink(code);

    expect(await runtime.peekLink(code)).toBeNull();
    expect(await runtime.confirmLink(42, code)).toBeNull();
    expect(await store.getTrackerAccount("jira", "acc-1")).toBeNull();
  });

  it("R3-bind: two people confirming one account at once: one is refused with 409, and the stored owner is the winner", async () => {
    const { store, runtime } = await setup();
    const forFirst = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);
    const forSecond = await store.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-1", displayName: "Ada" }, LINK_CODE_TTL_MS);

    const [first, second] = await Promise.allSettled([runtime.confirmLink(42, forFirst), runtime.confirmLink(43, forSecond)]);

    const refused = [first, second].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({ status: 409, message: REBIND });
    const winner = first.status === "fulfilled" ? 42 : 43;
    expect(await store.getTrackerAccount("jira", "acc-1")).toMatchObject({ githubId: winner });
  });

  it("R3-bind: a refused link requeues nothing, and the pending tickets stay pending", async () => {
    const { store, runtime } = await setup();
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 1 });
    await store.addTrackerPending({ provider: "jira", externalId: "10002", accountId: "acc-1", now: NOW });

    await expect(runtime.linkWithIdentity(43, { provider: "jira", externalAccountId: "acc-1" })).rejects.toMatchObject({ status: 409 });

    expect(await store.listTrackerPending("jira", "acc-1")).toEqual(["10002"]);
  });

  it("R3-requeue: a run after a crash queues each ticket once, and the ticket whose row survived is not queued twice", async () => {
    const { store, runtime } = await setup();
    for (const id of ["10001", "10002"]) {
      await store.addTrackerPending({ provider: "jira", externalId: id, accountId: "acc-1", now: NOW });
    }
    const remove = store.removeTrackerPending.bind(store);
    let removals = 0;
    store.removeTrackerPending = async (provider, externalId) => {
      removals += 1;
      if (removals === 1) throw new Error("crashed");
      return remove(provider, externalId);
    };

    await expect(runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).rejects.toThrow("crashed");
    // The first ticket was queued, but its row survived the crash, and the second ticket was never reached.
    expect(await store.listTrackerPending("jira", "acc-1")).toEqual(["10001", "10002"]);

    store.removeTrackerPending = remove;
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 1 });

    const jobs = await store.claimJobs({ limit: 10, now: NOW, leaseMs: 60_000, sink: INBOUND_SINK });
    expect(jobs.map((j) => j.event.nodeId).sort()).toEqual(["10001", "10002"]);
    expect(await store.listTrackerPending("jira", "acc-1")).toEqual([]);
  });

  it("R4-requeue-key: a later link of the same account, after an unlink, queues its pending ticket again", async () => {
    const { store, runtime, clock } = await setup();
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 1 });
    expect(await runtime.unlink(42, "jira")).toBe(1);

    // The same ticket is pending again, and the account is linked again a minute later.
    clock.at = NOW + 60_000;
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: clock.at });
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 1 });

    const jobs = await store.claimJobs({ limit: 10, now: clock.at, leaseMs: 60_000, sink: INBOUND_SINK });
    expect(jobs.map((j) => j.event.nodeId)).toEqual(["10001", "10001"]);
  });

  it("R4-requeue-key: one link run repeated at the same link time queues its pending ticket once", async () => {
    const { store, runtime, clock } = await setup();
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: NOW });
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 1 });

    // The row survived a crash after its enqueue, so the same link runs again at the same link time.
    await store.addTrackerPending({ provider: "jira", externalId: "10001", accountId: "acc-1", now: clock.at });
    expect(await runtime.linkWithIdentity(42, { provider: "jira", externalAccountId: "acc-1" })).toEqual({ provider: "jira", requeued: 0 });

    const jobs = await store.claimJobs({ limit: 10, now: clock.at, leaseMs: 60_000, sink: INBOUND_SINK });
    expect(jobs.map((j) => j.event.nodeId)).toEqual(["10001"]);
    expect(await store.listTrackerPending("jira", "acc-1")).toEqual([]);
  });
});
