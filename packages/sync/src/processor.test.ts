import { describe, expect, it, vi } from "vitest";
import { installationSink, JobEventProcessor, type Outbox, type SinkResolver } from "./processor";

interface Row { deliveryId: string; sink: string; kind: string; subject: string; action: string; nodeId: string | null }

/** Fake outbox with the store's rules: a delivery is recorded once, and (delivery, sink) is unique. */
function fakeOutbox() {
  const deliveries = new Set<string>();
  const rows: Row[] = [];
  const calls: Array<{ deliveryId: string; eventName: string; sinks: string[]; now: number }> = [];
  const outbox: Outbox = {
    async enqueue(input) {
      calls.push({ deliveryId: input.deliveryId, eventName: input.eventName, sinks: [...input.sinks], now: input.now });
      if (deliveries.has(input.deliveryId)) return false;
      deliveries.add(input.deliveryId);
      for (const sink of input.sinks) {
        if (rows.some((r) => r.deliveryId === input.deliveryId && r.sink === sink)) throw new Error("unique violation");
        rows.push({ deliveryId: input.deliveryId, sink, kind: input.event.kind, subject: input.event.subject, action: input.event.action, nodeId: input.event.nodeId });
      }
      return true;
    },
  };
  return { outbox, rows, calls };
}

const issuePayload = {
  action: "closed",
  issue: { node_id: "I_1", number: 7, title: "SECRET TITLE", html_url: "https://github.com/o/r/issues/7" },
  repository: { node_id: "R_1", full_name: "o/r", owner: { login: "o" } },
  sender: { login: "someone", type: "User" },
  installation: { id: 42 },
};

const projectItemPayload = {
  action: "created",
  projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_1", content_node_id: "DI_1" },
  organization: { login: "acme" },
  installation: { id: 42 },
};

const silentLog = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };

describe("JobEventProcessor", () => {
  it("queues an issue event for the live feed and returns queued", async () => {
    const { outbox, rows, calls } = fakeOutbox();
    const p = new JobEventProcessor(outbox, silentLog, { now: () => 1234 });
    expect(await p.process("issues", "d1", issuePayload)).toBe("queued");
    expect(calls).toEqual([{ deliveryId: "d1", eventName: "issues", sinks: ["live-feed"], now: 1234 }]);
    expect(rows).toEqual([{ deliveryId: "d1", sink: "live-feed", kind: "issue.closed", subject: "issue", action: "closed", nodeId: "I_1" }]);
  });

  it("writes no title or URL into the outbox row", async () => {
    const { outbox, rows } = fakeOutbox();
    await new JobEventProcessor(outbox, silentLog).process("issues", "d1", issuePayload);
    expect(JSON.stringify(rows)).not.toContain("SECRET");
    expect(JSON.stringify(rows)).not.toContain("http");
  });

  it("returns duplicate for a repeated delivery and adds no rows", async () => {
    const { outbox, rows } = fakeOutbox();
    const p = new JobEventProcessor(outbox, silentLog);
    expect(await p.process("issues", "d1", issuePayload)).toBe("queued");
    const before = rows.length;
    expect(await p.process("issues", "d1", issuePayload)).toBe("duplicate");
    expect(rows).toHaveLength(before);
    expect(before).toBe(1);
  });

  it("returns ignored for an unhandled event and never calls the outbox", async () => {
    const { outbox, calls } = fakeOutbox();
    const p = new JobEventProcessor(outbox, silentLog);
    expect(await p.process("star", "d2", { action: "created" })).toBe("ignored");
    expect(await p.process("issues", "d3", { action: "opened" })).toBe("ignored");
    expect(calls).toHaveLength(0);
  });

  it("expands discord and chat through the resolver, one sink per mapping", async () => {
    const { outbox, rows } = fakeOutbox();
    const seen: string[][] = [];
    const resolver: SinkResolver = {
      async resolve(_event, base) {
        seen.push(base);
        return ["live-feed", "discord:C1", "discord:C2", "chat:K1"];
      },
    };
    const p = new JobEventProcessor(outbox, silentLog, { resolver });
    expect(await p.process("projects_v2_item", "d4", projectItemPayload)).toBe("queued");
    expect(seen).toEqual([["live-feed", "discord", "chat", "tracker"]]);
    expect(rows.map((r) => r.sink)).toEqual(["live-feed", "discord:C1", "discord:C2", "chat:K1"]);
  });

  it("keeps only unique sink names, so the (delivery, sink) key cannot clash", async () => {
    const { outbox, calls } = fakeOutbox();
    const resolver: SinkResolver = { resolve: async () => ["live-feed", "discord:C1", "discord:C1", "live-feed"] };
    await new JobEventProcessor(outbox, silentLog, { resolver }).process("pull_request", "d5", { action: "closed", pull_request: { node_id: "PR_1" }, repository: { node_id: "R_1" } });
    expect(calls[0]?.sinks).toEqual(["live-feed", "discord:C1"]);
  });

  it("accepts a workflow sink from the resolver", async () => {
    const { outbox, rows } = fakeOutbox();
    const resolver: SinkResolver = { resolve: async () => ["live-feed", "discord:C1", "workflow"] };
    await new JobEventProcessor(outbox, silentLog, { resolver }).process("pull_request", "d6", { action: "closed", pull_request: { node_id: "PR_1" }, repository: { node_id: "R_1" } });
    expect(rows.map((r) => r.sink)).toEqual(["live-feed", "discord:C1", "workflow"]);
  });

  it("rejects a malformed sink name before any row is written", async () => {
    const { outbox, calls } = fakeOutbox();
    const resolver: SinkResolver = { resolve: async () => ["live-feed", "discord:"] };
    await expect(new JobEventProcessor(outbox, silentLog, { resolver }).process("issues", "d7", issuePayload)).rejects.toThrow(/invalid sink name/);
    expect(calls).toHaveLength(0);
  });

  it("propagates a resolver failure so the route can answer with a server error", async () => {
    const { outbox, calls } = fakeOutbox();
    const resolver: SinkResolver = { resolve: async () => { throw new Error("store down"); } };
    await expect(new JobEventProcessor(outbox, silentLog, { resolver }).process("issues", "d8", issuePayload)).rejects.toThrow("store down");
    expect(calls).toHaveLength(0);
  });

  it("without a resolver enqueues only the live feed, since no channel mappings are known", async () => {
    const { outbox, calls } = fakeOutbox();
    await new JobEventProcessor(outbox, silentLog).process("projects_v2_item", "d9", projectItemPayload);
    expect(calls[0]?.sinks).toEqual(["live-feed"]);
  });

  it("records a duplicate at info level", async () => {
    const { outbox } = fakeOutbox();
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const p = new JobEventProcessor(outbox, log);
    await p.process("issues", "dup", issuePayload);
    await p.process("issues", "dup", issuePayload);
    expect(log.info).toHaveBeenCalledOnce();
  });
});

describe("JobEventProcessor installation lifecycle hook", () => {
  const installationPayload = (action: string) => ({ action, installation: { id: 42, node_id: "I_INST", account: { login: "acme" } } });

  it("calls the lifecycle hook once for a newly queued installation event, and never for a duplicate", async () => {
    const { outbox } = fakeOutbox();
    const lifecycle = vi.fn(async () => {});
    const p = new JobEventProcessor(outbox, { warn: vi.fn(), error: vi.fn() }, { lifecycle });
    expect(await p.process("installation", "inst-1", installationPayload("deleted"))).toBe("queued");
    expect(await p.process("installation", "inst-1", installationPayload("deleted"))).toBe("duplicate");
    expect(lifecycle).toHaveBeenCalledOnce();
    expect(lifecycle.mock.calls[0]).toEqual([expect.objectContaining({ subject: "installation", action: "deleted", installationId: 42, owner: "acme" })]);
  });

  it("does not call the hook for other subjects", async () => {
    const { outbox } = fakeOutbox();
    const lifecycle = vi.fn(async () => {});
    const p = new JobEventProcessor(outbox, { warn: vi.fn(), error: vi.fn() }, { lifecycle });
    await p.process("issues", "i-1", issuePayload);
    await p.process("projects_v2_item", "p-1", projectItemPayload);
    expect(lifecycle).not.toHaveBeenCalled();
  });

  it("records the lifecycle update as an outbox job in the same write, so a failed inline update is retried", async () => {
    const { outbox, rows } = fakeOutbox();
    const lifecycle = vi.fn(async (_event: unknown): Promise<void> => {
      throw new Error("pool error");
    });
    const p = new JobEventProcessor(outbox, { warn: vi.fn(), error: vi.fn() }, { lifecycle });
    expect(await p.process("installation", "inst-3", installationPayload("deleted"))).toBe("queued");
    expect(rows.filter((r) => r.deliveryId === "inst-3").map((r) => r.sink)).toContain("installation");
    // The worker's installation sink runs the same update; once the store recovers it succeeds.
    lifecycle.mockResolvedValueOnce(undefined);
    const sink = installationSink(lifecycle);
    await sink.handle({ deliveryId: "inst-3", kind: "installation.deleted", subject: "installation", action: "deleted", installationId: 42, owner: "acme", nodeId: null, projectNodeId: null, contentNodeId: null, repositoryNodeId: null, headSha: null } as never);
    expect(lifecycle).toHaveBeenCalledTimes(2);
    // Other subjects get no installation job.
    await p.process("issues", "i-9", issuePayload);
    expect(rows.filter((r) => r.deliveryId === "i-9").map((r) => r.sink)).not.toContain("installation");
  });

  it("logs a failing hook without its message and still answers queued", async () => {
    const { outbox } = fakeOutbox();
    const log = { warn: vi.fn(), error: vi.fn() };
    const p = new JobEventProcessor(outbox, log, { lifecycle: async () => { throw new Error("postgres://user:secret@host"); } });
    expect(await p.process("installation", "inst-2", installationPayload("suspend"))).toBe("queued");
    expect(log.error).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.error.mock.calls[0])).not.toContain("secret");
  });
});

describe("JobEventProcessor tracker sink names (ADR 0012)", () => {
  const LINK_ID = "ab".repeat(32);

  it("accepts tracker:<64 lowercase hex> and tracker-inbound from the resolver", async () => {
    const { outbox, rows } = fakeOutbox();
    const resolver: SinkResolver = { resolve: async () => ["live-feed", `tracker:${LINK_ID}`, "tracker-inbound"] };
    expect(await new JobEventProcessor(outbox, silentLog, { resolver }).process("issues", "t1", issuePayload)).toBe("queued");
    expect(rows.map((r) => r.sink)).toEqual(["live-feed", `tracker:${LINK_ID}`, "tracker-inbound"]);
  });

  it.each([["tracker:abc"], ["tracker:"], [`tracker:${"AB".repeat(32)}`]])("rejects %s before any row is written", async (name) => {
    const { outbox, calls } = fakeOutbox();
    const resolver: SinkResolver = { resolve: async () => ["live-feed", name] };
    await expect(new JobEventProcessor(outbox, silentLog, { resolver }).process("issues", "t2", issuePayload)).rejects.toThrow(/invalid sink name/);
    expect(calls).toHaveLength(0);
  });
});

describe("JobEventProcessor, personal notifications (ADR 0015)", () => {
  const pushResolver: SinkResolver = {
    async resolve(event, base) {
      const out: string[] = base.filter((n) => n === "live-feed");
      if (base.includes("push")) for (const id of event.notify?.userIds ?? []) out.push(`push:${id}`);
      return out;
    },
  };
  const reviewRequested = {
    action: "review_requested",
    pull_request: { node_id: "PR_1", title: "SECRET TITLE" },
    requested_reviewer: { id: 42, login: "ada", type: "User" },
    repository: { node_id: "R_1", owner: { login: "o" } },
    sender: { id: 7, login: "someone", type: "User" },
  };

  it("routes a review request to a push job for the reviewer, and stores neither the login nor who was notified", async () => {
    const enqueued: unknown[] = [];
    const outbox: Outbox = { enqueue: async (input) => (enqueued.push(input.event), true) };
    const p = new JobEventProcessor(outbox, silentLog, { resolver: pushResolver });
    expect(await p.process("pull_request", "d1", reviewRequested)).toBe("queued");
    const stored = JSON.stringify(enqueued);
    expect(stored).not.toContain("ada");
    expect(stored).not.toContain("notify");
    expect(stored).not.toContain("SECRET");
  });

  it("writes push:<id> sinks, and never notifies people about their own action", async () => {
    const { outbox, calls } = fakeOutbox();
    const p = new JobEventProcessor(outbox, silentLog, { resolver: pushResolver });
    await p.process("pull_request", "d1", reviewRequested);
    await p.process("pull_request", "d2", { ...reviewRequested, requested_reviewer: { id: 7, type: "User" } });
    expect(calls.map((c) => c.sinks)).toEqual([["live-feed", "push:42"], ["live-feed"]]);
  });

  it("turns mentioned logins into known users' ids through the lookup", async () => {
    const { outbox, calls } = fakeOutbox();
    const idsForLogins = vi.fn(async (logins: string[]) => (logins.includes("ada") ? [42] : []));
    const p = new JobEventProcessor(outbox, silentLog, { resolver: pushResolver, recipients: { idsForLogins } });
    await p.process("discussion_comment", "d1", {
      action: "created",
      comment: { node_id: "DC_1", body: "What do you think, @Ada and @stranger?" },
      discussion: { node_id: "D_1" },
      repository: { node_id: "R_1", owner: { login: "o" } },
      sender: { id: 7, type: "User" },
    });
    expect(idsForLogins).toHaveBeenCalledWith(["ada", "stranger"]);
    expect(calls[0]?.sinks).toEqual(["live-feed", "push:42"]);
  });

  it("refuses a malformed push sink name from a resolver", async () => {
    const { outbox } = fakeOutbox();
    const bad: SinkResolver = { resolve: async () => ["push:ada"] };
    await expect(new JobEventProcessor(outbox, silentLog, { resolver: bad }).process("issues", "d1", issuePayload)).rejects.toThrow(/invalid sink name/);
  });
});
