import { createHash } from "node:crypto";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { receiveTrackerWebhook } from "./intake";
import type { InboundEvent, TrackerAdapter, TrackerDeps } from "./types";

const NOW = 1_800_000_000_000;
const SECRET = "Secret launch plan";

const EVENT: InboundEvent = {
  provider: "jira",
  kind: "created",
  externalId: "10001",
  actorId: "acc-1",
  eventKey: "evt-1",
};

interface SetupOpts {
  /** No adapter is configured for the provider. */
  none?: boolean;
  verify?: boolean;
  /** The event the adapter reads from the body. Read at each call, so a test may change it between deliveries. */
  parse?: InboundEvent | null;
  parseThrows?: boolean;
  self?: string | null;
  selfThrows?: boolean;
}

function setup(o: SetupOpts = {}) {
  const store = new MemoryStore(() => NOW);
  const selfAccountId = vi.fn(async () => {
    if (o.selfThrows) throw new Error("no account");
    return o.self === undefined ? null : o.self;
  });
  const adapter: TrackerAdapter = {
    provider: "jira",
    canRead: true,
    verifyWebhook: () => o.verify ?? true,
    parseWebhook: () => {
      if (o.parseThrows) throw new Error("bad body");
      return o.parse === undefined ? EVENT : o.parse;
    },
    getTicket: async () => null,
    moveToCategory: async () => "unchanged",
    comment: async () => undefined,
    getComment: async () => null,
    addRemoteLink: async () => undefined,
    selfAccountId,
  };
  const deps: TrackerDeps = {
    store,
    adapters: o.none ? {} : { jira: adapter },
    routes: [],
    repoGates: [],
    publicUrl: "https://ops.example.com",
    now: () => NOW,
    linking: {},
    forUser: async () => {
      throw new Error("intake makes no GitHub call");
    },
  };
  return { store, deps, selfAccountId, o };
}

async function queued(store: MemoryStore) {
  return store.claimJobs({ limit: 10, now: NOW, leaseMs: 60_000, sink: "tracker-inbound" });
}

describe("receiveTrackerWebhook", () => {
  it("answers unauthorized for a bad signature, and queues nothing", async () => {
    const { store, deps } = setup({ verify: false });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("unauthorized");
    expect(await queued(store)).toEqual([]);
  });

  it("answers unconfigured when the provider has no adapter", async () => {
    const { deps } = setup({ none: true });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("unconfigured");
  });

  it("answers invalid for a body that is not JSON", async () => {
    const { store, deps } = setup();
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{not json")).toBe("invalid");
    expect(await queued(store)).toEqual([]);
  });

  it("answers ignored when the adapter reads no event from the body", async () => {
    const { store, deps } = setup({ parse: null });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("ignored");
    expect(await queued(store)).toEqual([]);
  });

  it("answers ignored when the adapter's parse throws", async () => {
    const { store, deps } = setup({ parseThrows: true });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("ignored");
    expect(await queued(store)).toEqual([]);
  });

  it("queues a created event as one tracker-inbound job with ids only, under a per-ticket delivery id (C-deterministic)", async () => {
    const { store, deps } = setup();
    const body = JSON.stringify({ issue: { summary: SECRET } });

    expect(await receiveTrackerWebhook(deps, "jira", {}, body)).toBe("queued");

    const jobs = await queued(store);
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job?.sink).toBe("tracker-inbound");
    expect(Object.keys(job?.event ?? {}).sort()).toEqual(
      ["action", "contentNodeId", "deliveryId", "headSha", "installationId", "kind", "nodeId", "owner", "projectNodeId", "repositoryNodeId", "subject"].sort(),
    );
    expect(job?.event).toMatchObject({
      deliveryId: createHash("sha256").update("created|jira|10001").digest("hex"),
      kind: "jira:created",
      subject: "tracker",
      action: "created",
      nodeId: "10001",
      contentNodeId: "acc-1",
    });
    expect(JSON.stringify(job)).not.toContain(SECRET);
  });

  it("answers duplicate when the same delivery arrives twice", async () => {
    const { store, deps } = setup();
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("queued");
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("duplicate");
    expect(await queued(store)).toHaveLength(1);
  });

  it("C-deterministic: two created deliveries of one ticket queue one job, since the id is per ticket", async () => {
    const o: SetupOpts = {};
    const { store, deps } = setup(o);
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("queued");
    o.parse = { ...EVENT, eventKey: "evt-2" };
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("duplicate");
    expect(await queued(store)).toHaveLength(1);
  });

  it("C-deterministic: status events keep the provider's own delivery key", async () => {
    const { store, deps } = setup({ parse: { ...EVENT, kind: "status_changed", eventKey: "evt-9" } });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("queued");
    const [job] = await queued(store);
    expect(job?.event).toMatchObject({ deliveryId: "evt-9", kind: "jira:status_changed", action: "status_changed" });
  });

  it("C-selfcheck: the request makes no tracker call, so the integration's own writes are queued and dropped later", async () => {
    const { store, deps, selfAccountId } = setup({ self: "acc-1" });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("queued");
    expect(selfAccountId).not.toHaveBeenCalled();
    expect(await queued(store)).toHaveLength(1);
  });

  it("C-selfcheck: a failing own-account lookup cannot stop intake, since intake never makes it", async () => {
    const { store, deps, selfAccountId } = setup({ selfThrows: true });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("queued");
    expect(selfAccountId).not.toHaveBeenCalled();
    expect(await queued(store)).toHaveLength(1);
  });

  it("queues an event with no actor without asking for the own account", async () => {
    const { store, deps, selfAccountId } = setup({ parse: { ...EVENT, actorId: null }, selfThrows: true });
    expect(await receiveTrackerWebhook(deps, "jira", {}, "{}")).toBe("queued");
    expect(selfAccountId).not.toHaveBeenCalled();
    expect(await queued(store)).toHaveLength(1);
  });
});
