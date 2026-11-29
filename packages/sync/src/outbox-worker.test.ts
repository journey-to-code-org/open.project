import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobEvent } from "./events";
import { OutboxWorker, backoffMs, sanitizeError, type OutboxJob, type OutboxStore } from "./outbox-worker";
import type { JobEventSink } from "./processor";

const event: JobEvent = {
  deliveryId: "d1", kind: "issue.closed", subject: "issue", action: "closed", installationId: 42, owner: "o",
  nodeId: "I_1", projectNodeId: null, contentNodeId: null, repositoryNodeId: "R_1", headSha: null,
};

const silentLog = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };

function job(id: string, sink: string, attempts: number): OutboxJob {
  return { id, sink, attempts, event };
}

/** Fake store with a claim that mimics the Postgres rules: due pending rows, or running rows whose lease expired. */
function leaseStore(initial: Array<{ id: string; sink: string; attempts?: number; nextAttemptAt?: number }>) {
  type Row = { id: string; sink: string; status: "pending" | "running" | "done" | "dead"; attempts: number; nextAttemptAt: number; lockedUntil: number | null; error: string | null };
  const rows: Row[] = initial.map((r) => ({ id: r.id, sink: r.sink, status: "pending", attempts: r.attempts ?? 0, nextAttemptAt: r.nextAttemptAt ?? 0, lockedUntil: null, error: null }));
  const claims: Array<{ limit: number; now: number; leaseMs: number }> = [];
  const store: OutboxStore = {
    async claimJobs(o) {
      claims.push(o);
      const due = rows.filter((r) => (r.status === "pending" && r.nextAttemptAt <= o.now) || (r.status === "running" && r.lockedUntil !== null && r.lockedUntil < o.now));
      const taken = due.slice(0, o.limit);
      for (const r of taken) {
        r.status = "running";
        r.attempts += 1;
        r.lockedUntil = o.now + o.leaseMs;
      }
      return taken.map((r) => ({ id: r.id, sink: r.sink, attempts: r.attempts, event }));
    },
    async completeJob(id) {
      const r = rows.find((x) => x.id === id)!;
      r.status = "done";
      r.lockedUntil = null;
    },
    async failJob(id, o) {
      const r = rows.find((x) => x.id === id)!;
      r.status = o.dead ? "dead" : "pending";
      r.nextAttemptAt = o.nextAttemptAt;
      r.lockedUntil = null;
      r.error = o.error;
    },
  };
  return { store, rows, claims };
}

describe("backoffMs", () => {
  it("follows the exact table: 5 s doubling, capped at 3600 s", () => {
    expect(backoffMs(1, 0)).toBe(5_000);
    expect(backoffMs(2, 0)).toBe(10_000);
    expect(backoffMs(3, 0)).toBe(20_000);
    expect(backoffMs(4, 0)).toBe(40_000);
    expect(backoffMs(5, 0)).toBe(80_000);
    expect(backoffMs(6, 0)).toBe(160_000);
    expect(backoffMs(7, 0)).toBe(320_000);
    expect(backoffMs(8, 0)).toBe(640_000);
    expect(backoffMs(10, 0)).toBe(2_560_000);
    expect(backoffMs(11, 0)).toBe(3_600_000);
    expect(backoffMs(12, 0)).toBe(3_600_000);
  });

  it("adds the jitter after the cap", () => {
    expect(backoffMs(1, 250)).toBe(5_250);
    expect(backoffMs(20, 1_000)).toBe(3_601_000);
  });

  it("rejects an attempt below 1 and a jitter outside 0 to 1000 ms", () => {
    expect(() => backoffMs(0, 0)).toThrow(RangeError);
    expect(() => backoffMs(1.5, 0)).toThrow(RangeError);
    expect(() => backoffMs(1, -1)).toThrow(RangeError);
    expect(() => backoffMs(1, 1001)).toThrow(RangeError);
  });
});

describe("sanitizeError", () => {
  it("returns the status code when the error carries one", () => {
    expect(sanitizeError(Object.assign(new Error("rate limited at https://hooks.example/x"), { status: 429 }))).toBe("HTTP 429");
  });

  it("returns the class name and never the message", () => {
    const text = sanitizeError(new TypeError("failed to post https://discord.com/api/webhooks/1/SECRET_TOKEN"));
    expect(text).toBe("TypeError");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("webhooks");
  });

  it("falls back to Error for a name that is not a plain identifier, or for a non-error", () => {
    const odd = new Error("x");
    odd.name = "bad name with spaces https://x";
    expect(sanitizeError(odd)).toBe("Error");
    expect(sanitizeError("a string with a token ghp_abcdef")).toBe("Error");
  });
});

describe("OutboxWorker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("completes a job when its sink succeeds", async () => {
    const handled: string[] = [];
    const sink: JobEventSink = { name: "live-feed", handle: async (e) => void handled.push(e.kind) };
    const completed: string[] = [];
    const store: OutboxStore = {
      claimJobs: async () => [job("j1", "live-feed", 1)],
      completeJob: async (id) => void completed.push(id),
      failJob: vi.fn(async (..._args: any[]) => {}),
    };
    const worker = new OutboxWorker({ store, sinks: [sink], log: silentLog, now: () => 0 });
    expect(await worker.tick()).toBe(1);
    expect(handled).toEqual(["issue.closed"]);
    expect(completed).toEqual(["j1"]);
    expect(store.failJob).not.toHaveBeenCalled();
  });

  it("schedules a retry with the exact backoff for the first failure", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter floor(0.5 * 1001) = 500
    const sink: JobEventSink = { name: "live-feed", handle: async () => { throw new Error("boom"); } };
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("j1", "live-feed", 1)], completeJob: vi.fn(async (..._args: any[]) => {}), failJob };
    await new OutboxWorker({ store, sinks: [sink], log: silentLog, now: () => 1_000_000 }).tick();
    expect(failJob).toHaveBeenCalledWith("j1", { error: "Error", nextAttemptAt: 1_000_000 + 5_000 + 500, dead: false });
  });

  it("marks the job dead on the eighth failure, not before", async () => {
    const sink: JobEventSink = { name: "live-feed", handle: async () => { throw new Error("x"); } };
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = {
      claimJobs: async () => [job("j1", "live-feed", 7), job("j2", "live-feed", 8)],
      completeJob: vi.fn(async (..._args: any[]) => {}),
      failJob,
    };
    await new OutboxWorker({ store, sinks: [sink], log: silentLog, now: () => 0 }).tick();
    const byId = Object.fromEntries(failJob.mock.calls.map((c) => [c[0], c[1]]));
    expect(byId.j1?.dead).toBe(false);
    expect(byId.j2?.dead).toBe(true);
  });

  it("uses eight attempts by default", async () => {
    const sink: JobEventSink = { name: "live-feed", handle: async () => { throw new Error("x"); } };
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("j1", "live-feed", 8)], completeJob: vi.fn(async (..._args: any[]) => {}), failJob };
    await new OutboxWorker({ store, sinks: [sink], log: silentLog }).tick();
    expect(failJob.mock.calls[0]?.[1].dead).toBe(true);
  });

  it("honours a configured maxAttempts", async () => {
    const sink: JobEventSink = { name: "live-feed", handle: async () => { throw new Error("x"); } };
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("j1", "live-feed", 3)], completeJob: vi.fn(async (..._args: any[]) => {}), failJob };
    await new OutboxWorker({ store, sinks: [sink], log: silentLog, maxAttempts: 3 }).tick();
    expect(failJob.mock.calls[0]?.[1].dead).toBe(true);
  });

  it("stores fixed error text, never a message that carries a webhook URL", async () => {
    const sink: JobEventSink = {
      name: "discord:C1",
      handle: async () => { throw new TypeError("POST https://discord.com/api/webhooks/123/SECRET_TOKEN failed"); },
    };
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("j1", "discord:C1", 1)], completeJob: vi.fn(async (..._args: any[]) => {}), failJob };
    await new OutboxWorker({ store, sinks: [sink], log: silentLog }).tick();
    const stored = JSON.stringify(failJob.mock.calls[0]);
    expect(stored).not.toContain("SECRET_TOKEN");
    expect(stored).not.toContain("webhooks");
    expect(failJob.mock.calls[0]?.[1].error).toBe("TypeError");
  });

  it("fails a job whose sink is not registered, with a retry, not a silent drop", async () => {
    const failJob = vi.fn(async (..._args: any[]) => {});
    const completeJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("j1", "chat:missing", 1)], completeJob, failJob };
    await new OutboxWorker({ store, sinks: [], log: silentLog, now: () => 0 }).tick();
    expect(completeJob).not.toHaveBeenCalled();
    expect(failJob.mock.calls[0]?.[1]).toMatchObject({ error: "SinkNotRegistered", dead: false });
  });

  it("does not let one failing sink block another", async () => {
    const ok = vi.fn(async (..._args: any[]) => {});
    const sinks: JobEventSink[] = [
      { name: "discord:C1", handle: async () => { throw new Error("down"); } },
      { name: "live-feed", handle: ok },
    ];
    const completeJob = vi.fn(async (..._args: any[]) => {});
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("a", "discord:C1", 1), job("b", "live-feed", 1)], completeJob, failJob };
    expect(await new OutboxWorker({ store, sinks, log: silentLog }).tick()).toBe(2);
    expect(ok).toHaveBeenCalledOnce();
    expect(completeJob).toHaveBeenCalledWith("b");
    expect(failJob.mock.calls[0]?.[0]).toBe("a");
  });

  it("passes the clock, lease and batch size to claimJobs", async () => {
    const { store, claims } = leaseStore([]);
    await new OutboxWorker({ store, sinks: [], log: silentLog, now: () => 777, leaseMs: 1234, batch: 5 }).tick();
    expect(claims).toEqual([{ limit: 5, now: 777, leaseMs: 1234 }]);
  });

  it("reclaims a job whose lease expired after a crashed worker", async () => {
    const { store, rows } = leaseStore([{ id: "j1", sink: "live-feed" }]);
    // A worker claims the job at t=0 and dies without completing it.
    await store.claimJobs({ limit: 1, now: 0, leaseMs: 60_000 });
    expect(rows[0]?.status).toBe("running");

    const handled: string[] = [];
    const sink: JobEventSink = { name: "live-feed", handle: async () => void handled.push("ok") };
    const worker = new OutboxWorker({ store, sinks: [sink], log: silentLog, now: () => 61_000, leaseMs: 60_000 });
    expect(await worker.tick()).toBe(1);
    expect(handled).toEqual(["ok"]);
    expect(rows[0]).toMatchObject({ status: "done", attempts: 2 });
  });

  it("does not reclaim a job whose lease is still live", async () => {
    const { store, rows } = leaseStore([{ id: "j1", sink: "live-feed" }]);
    await store.claimJobs({ limit: 1, now: 0, leaseMs: 60_000 });
    const handle = vi.fn(async (..._args: any[]) => {});
    const worker = new OutboxWorker({ store, sinks: [{ name: "live-feed", handle }], log: silentLog, now: () => 30_000, leaseMs: 60_000 });
    expect(await worker.tick()).toBe(0);
    expect(handle).not.toHaveBeenCalled();
    expect(rows[0]?.status).toBe("running");
  });

  it("skips a pending job until its nextAttemptAt has passed", async () => {
    const { store } = leaseStore([{ id: "j1", sink: "live-feed", attempts: 1, nextAttemptAt: 10_000 }]);
    const handle = vi.fn(async (..._args: any[]) => {});
    const worker = new OutboxWorker({ store, sinks: [{ name: "live-feed", handle }], log: silentLog, now: () => 5_000 });
    expect(await worker.tick()).toBe(0);
    expect(handle).not.toHaveBeenCalled();
  });

  it("keeps the other jobs when a store call fails for one of them", async () => {
    const completeJob = vi.fn(async (id: string) => {
      if (id === "a") throw new Error("connection reset");
    });
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const store: OutboxStore = { claimJobs: async () => [job("a", "live-feed", 1), job("b", "live-feed", 1)], completeJob, failJob: vi.fn(async (..._args: any[]) => {}) };
    const sinks: JobEventSink[] = [{ name: "live-feed", handle: async () => {} }];
    expect(await new OutboxWorker({ store, sinks, log }).tick()).toBe(2);
    expect(completeJob).toHaveBeenCalledWith("b");
    expect(log.error).toHaveBeenCalledOnce();
  });
});

describe("OutboxWorker per-channel sinks and claim filters", () => {
  it("builds a sink for a per-channel name through resolveSink, and completes the job", async () => {
    const handled: string[] = [];
    const resolveSink = vi.fn((name: string): JobEventSink | null =>
      name.startsWith("discord:") ? { name, handle: async () => void handled.push(name) } : null,
    );
    const completeJob = vi.fn(async (..._args: any[]) => {});
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("a", "discord:C9", 1), job("b", "chat:none", 1)], completeJob, failJob };
    await new OutboxWorker({ store, sinks: [], log: silentLog, now: () => 0, resolveSink }).tick();
    expect(handled).toEqual(["discord:C9"]);
    expect(completeJob).toHaveBeenCalledWith("a");
    expect(failJob.mock.calls[0]?.[0]).toBe("b");
    expect(failJob.mock.calls[0]?.[1]).toMatchObject({ error: "SinkNotRegistered", dead: false });
  });

  it("prefers a fixed sink over resolveSink, and records a throwing resolver as a failed job", async () => {
    const fixed = vi.fn(async (..._args: any[]) => {});
    const resolveSink = vi.fn((name: string): JobEventSink | null => {
      if (name === "live-feed") return { name, handle: async () => { throw new Error("wrong sink"); } };
      throw new TypeError("bad channel id");
    });
    const completeJob = vi.fn(async (..._args: any[]) => {});
    const failJob = vi.fn(async (..._args: any[]) => {});
    const store: OutboxStore = { claimJobs: async () => [job("a", "live-feed", 1), job("b", "discord:x", 1)], completeJob, failJob };
    await new OutboxWorker({ store, sinks: [{ name: "live-feed", handle: fixed }], log: silentLog, now: () => 0, resolveSink }).tick();
    expect(fixed).toHaveBeenCalledOnce();
    expect(completeJob).toHaveBeenCalledWith("a");
    expect(failJob.mock.calls[0]?.[1]).toMatchObject({ error: "TypeError" });
  });

  it("passes excludeSinks to claimJobs, so workflow jobs stay for the workflow task", async () => {
    const { store, claims, rows } = leaseStore([{ id: "w", sink: "workflow" }]);
    await new OutboxWorker({ store, sinks: [], log: silentLog, now: () => 1, batch: 3, excludeSinks: ["workflow"] }).tick();
    expect(claims).toEqual([{ limit: 3, now: 1, leaseMs: 60_000, excludeSinks: ["workflow"] }]);
    // The fake store ignores the filter; the contract test covers the real stores. Only the arguments are checked here.
    expect(rows).toHaveLength(1);
  });
});

describe("OutboxWorker pool (drain) and sink timeout", () => {
  it("keeps claiming and finishing other jobs while one sink call hangs", async () => {
    const { store, rows } = leaseStore([
      { id: "slow", sink: "discord:C1" },
      { id: "a", sink: "live-feed" },
      { id: "b", sink: "live-feed" },
      { id: "c", sink: "live-feed" },
    ]);
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    const done: string[] = [];
    const sinks: JobEventSink[] = [
      { name: "discord:C1", handle: () => hang },
      { name: "live-feed", handle: async () => void done.push("x") },
    ];
    // Two slots: the hung job holds one, and the other slot works through a, b and c.
    const worker = new OutboxWorker({ store, sinks, log: silentLog, now: () => 0, batch: 2, pollMs: 5, drainMs: 10_000, sinkTimeoutMs: 10_000 });
    const draining = worker.drain();
    await vi.waitFor(() => expect(done).toHaveLength(3));
    expect(rows.filter((r) => r.sink === "live-feed").every((r) => r.status === "done")).toBe(true);
    expect(rows.find((r) => r.id === "slow")?.status).toBe("running");
    release();
    expect(await draining).toBe(false);
    expect(rows.find((r) => r.id === "slow")?.status).toBe("done");
  });

  it("fails a sink call that runs past sinkTimeoutMs as SinkTimeout, with a retry", async () => {
    const { store, rows } = leaseStore([{ id: "slow", sink: "live-feed" }]);
    const sinks: JobEventSink[] = [{ name: "live-feed", handle: () => new Promise<void>(() => {}) }];
    expect(await new OutboxWorker({ store, sinks, log: silentLog, now: () => 0, sinkTimeoutMs: 20 }).tick()).toBe(1);
    expect(rows[0]).toMatchObject({ status: "pending", error: "SinkTimeout" });
  });
});
