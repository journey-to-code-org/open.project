import type { MappingChecker, WorkerTask } from "@open-project/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TIMER_MS, outboxTask, pruneTask, reconcileTask, startWorker } from "./worker";

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  log.warn.mockClear();
  log.error.mockClear();
  log.info.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("startWorker", () => {
  it("runs an interval task on its cadence with the clock's now", async () => {
    let now = 1_000;
    const run = vi.fn(async (_t: number) => {});
    const worker = startWorker({ tasks: [{ name: "t", everyMs: 1_000, run }], now: () => now, log });
    now = 3_500;
    await vi.advanceTimersByTimeAsync(3_500);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenLastCalledWith(3_500);
    await worker.stop();
  });

  it("never overlaps an interval task with itself", async () => {
    const gate = deferred();
    const run = vi.fn(() => gate.promise);
    const worker = startWorker({ tasks: [{ name: "slow", everyMs: 1_000, run }], log, drainMs: 60_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("logs a failed run and keeps the scheduler going", async () => {
    const run = vi.fn(async () => {
      throw new Error("boom");
    });
    const worker = startWorker({ tasks: [{ name: "flaky", everyMs: 1_000, run }], log });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ task: "flaky" }), "worker task failed");
    await worker.stop();
  });

  it("runs a continuous task in a loop until stopped", async () => {
    const run = vi.fn(async () => {});
    const worker = startWorker({ tasks: [{ name: "outbox", everyMs: "continuous", run }], idleMs: 100, log });
    await vi.advanceTimersByTimeAsync(350);
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(3);
    await worker.stop();
    const seen = run.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.mock.calls.length).toBe(seen);
  });

  it("stop waits for an in-flight run to finish, then resolves", async () => {
    const gate = deferred();
    const finished = vi.fn();
    const run = vi.fn(async () => {
      await gate.promise;
      finished();
    });
    const worker = startWorker({ tasks: [{ name: "busy", everyMs: 1_000, run }], drainMs: 10_000, log });
    await vi.advanceTimersByTimeAsync(1_000);
    let stopped = false;
    const stopping = worker.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;
    expect(stopped).toBe(true);
    expect(finished).toHaveBeenCalledOnce();
  });

  it("stop gives up after the drain window and warns", async () => {
    const run = vi.fn(() => new Promise<void>(() => {}));
    const worker = startWorker({ tasks: [{ name: "stuck", everyMs: 1_000, run }], drainMs: 10_000, log });
    await vi.advanceTimersByTimeAsync(1_000);
    let stopped = false;
    const stopping = worker.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    expect(stopped).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ running: 1 }), expect.any(String));
  });

  it("stops claiming new interval runs once stop has begun", async () => {
    const run = vi.fn(async () => {});
    const worker = startWorker({ tasks: [{ name: "t", everyMs: 1_000, run }], log });
    await worker.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("reconcile task (DESIGN.md 2.4)", () => {
  function fakes(over: { redeliver?: () => Promise<number>; checkers?: MappingChecker[] } = {}) {
    const order: string[] = [];
    const feed = { reconcileAll: vi.fn(() => void order.push("feed")) };
    const redeliverFailed = vi.fn(over.redeliver ?? (async () => (order.push("redeliver"), 2)));
    const checkers: MappingChecker[] = over.checkers ?? [
      { kind: "discord", check: vi.fn(async () => void order.push("discord")) },
      { kind: "chat", check: vi.fn(async () => void order.push("chat")) },
    ];
    const setWatermark = vi.fn(async () => {
      order.push("watermark");
    });
    const task = reconcileTask({ store: { setWatermark }, feed, redeliverFailed, checkers, intervalMs: 6 * 3_600_000, log });
    return { task, feed, redeliverFailed, checkers, setWatermark, order };
  }

  it("re-reads boards, redelivers failures, re-checks mappings, then records the watermark", async () => {
    const f = fakes();
    await f.task.run(42_000);
    expect(f.order).toEqual(["feed", "redeliver", "discord", "chat", "watermark"]);
    expect(f.setWatermark).toHaveBeenCalledWith("reconcile", null, 42_000);
    expect(f.task.everyMs).toBe(6 * 3_600_000);
  });

  it("a failed redelivery does not stop the mapping checks or the watermark", async () => {
    const f = fakes({
      redeliver: async () => {
        throw new Error("App JWT rejected");
      },
    });
    await f.task.run(1);
    expect(f.checkers[0]!.check).toHaveBeenCalledWith(1);
    expect(f.checkers[1]!.check).toHaveBeenCalledWith(1);
    expect(f.setWatermark).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining("redelivering"));
  });

  it("one failing mapping check does not stop the others", async () => {
    const f = fakes({
      checkers: [
        { kind: "discord", check: vi.fn(async () => {
          throw new Error("channel gone");
        }) },
        { kind: "chat", check: vi.fn(async () => {}) },
      ],
    });
    await f.task.run(7);
    expect(f.checkers[1]!.check).toHaveBeenCalledWith(7);
    expect(f.setWatermark).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ kind: "discord" }), expect.any(String));
  });
});

describe("prune task (DESIGN.md 6.3)", () => {
  it("runs hourly, passes the clock and retention, and logs the counts", async () => {
    const prune = vi.fn(async () => ({ outbox_done: 3, webhook_deliveries: 1 }));
    const task: WorkerTask = pruneTask({
      store: { prune },
      retention: { deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 },
      log,
    });
    expect(task.everyMs).toBe(3_600_000);
    await task.run(9_999);
    expect(prune).toHaveBeenCalledWith({ now: 9_999, deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
    expect(log.info).toHaveBeenCalledWith({ outbox_done: 3, webhook_deliveries: 1 }, "prune finished");
  });
});

describe("outbox task", () => {
  it("runs one outbox pass per run", async () => {
    const tick = vi.fn(async () => 2);
    const task = outboxTask({ tick });
    expect(task.everyMs).toBe("continuous");
    await task.run(0);
    expect(tick).toHaveBeenCalledOnce();
  });
});

describe("first runs after boot and long intervals", () => {
  const HOUR = 3_600_000;
  const reconcile = (getWatermark: () => Promise<{ cursor: string | null; reconciledAt: number } | null>, run = vi.fn(async () => 0)) =>
    reconcileTask({ store: { setWatermark: vi.fn(async () => {}), getWatermark }, feed: { reconcileAll: vi.fn() }, redeliverFailed: run, checkers: [], intervalMs: 6 * HOUR, log });

  it("runs an overdue reconcile soon after boot instead of a full interval later", async () => {
    const now = 100 * HOUR;
    const redeliver = vi.fn(async () => 0);
    const worker = startWorker({ tasks: [reconcile(async () => ({ cursor: null, reconciledAt: now - 7 * HOUR }), redeliver)], now: () => now, log });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(redeliver).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("runs a never-recorded reconcile soon after boot, and a recent one when it falls due", async () => {
    const now = 100 * HOUR;
    const never = vi.fn(async () => 0);
    const w1 = startWorker({ tasks: [reconcile(async () => null, never)], now: () => now, log });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(never).toHaveBeenCalledOnce();
    await w1.stop();

    const recent = vi.fn(async () => 0);
    const w2 = startWorker({ tasks: [reconcile(async () => ({ cursor: null, reconciledAt: now - 5 * HOUR }), recent)], now: () => now, log });
    await vi.advanceTimersByTimeAsync(HOUR - 1_000);
    expect(recent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(recent).toHaveBeenCalledOnce();
    await w2.stop();
  });

  it("prunes soon after boot", async () => {
    const prune = vi.fn(async () => ({}));
    const worker = startWorker({ tasks: [pruneTask({ store: { prune }, retention: { deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 }, log })], log });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(prune).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("an interval longer than Node's timer limit waits its full length instead of firing every 1 ms", async () => {
    const run = vi.fn(async () => {});
    const everyMs = 720 * HOUR;
    expect(everyMs).toBeGreaterThan(MAX_TIMER_MS);
    const worker = startWorker({ tasks: [{ name: "monthly", everyMs, run }], log });
    await vi.advanceTimersByTimeAsync(MAX_TIMER_MS + 10);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(everyMs - MAX_TIMER_MS);
    expect(run).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("runs a continuous task again at once when it reports more work, and sleeps only when it does not", async () => {
    let left = 3;
    const run = vi.fn(async () => left-- > 0);
    const worker = startWorker({ tasks: [{ name: "outbox", everyMs: "continuous", run }], idleMs: 10_000, log });
    await vi.advanceTimersByTimeAsync(0);
    // Three full passes plus the one that found nothing, all before the first idle sleep ends.
    expect(run).toHaveBeenCalledTimes(4);
    await worker.stop();
  });

  it("the outbox task reports more work from the worker's pool", async () => {
    const drain = vi.fn(async () => true);
    const tick = vi.fn(async () => 0);
    expect(await outboxTask({ tick, drain }).run(0)).toBe(true);
    expect(tick).not.toHaveBeenCalled();
    expect(await outboxTask({ tick: async () => 20 }).run(0)).toBe(true);
    expect(await outboxTask({ tick: async () => 0 }).run(0)).toBe(false);
  });
});
