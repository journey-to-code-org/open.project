// Background scheduler (DESIGN.md 2.9, 10.5). One scheduler runs the registered tasks. On stop it stops
// claiming new work and waits up to drainMs (10 s) for in-flight runs, then resolves so the server can close.
import type { MappingChecker, Logger as SyncLogger, WorkerTask } from "@open-project/sync";
import type { Store } from "@open-project/store";

export { type MappingChecker, type WorkerTask } from "@open-project/sync";

export interface WorkerOptions {
  /** Tasks to run. main.ts passes the platform tasks plus whatever packages registered. */
  tasks: WorkerTask[];
  /** Epoch ms source. Tests pass a fake clock. */
  now?: () => number;
  /** How long stop() waits for in-flight runs (DESIGN.md 2.9: 10 s). */
  drainMs?: number;
  /** Pause between runs of a continuous task. */
  idleMs?: number;
  log?: Pick<SyncLogger, "warn" | "error"> & { info?(obj: unknown, msg?: string): void };
}

/**
 * Starts every task on one scheduler. Interval tasks never overlap themselves; a run that is still going
 * when its next tick arrives is skipped. Continuous tasks loop with idleMs between runs.
 */
export function startWorker(opts: WorkerOptions): { stop(): Promise<void> } {
  const now = opts.now ?? Date.now;
  const drainMs = opts.drainMs ?? 10_000;
  const idleMs = opts.idleMs ?? 1_000;
  const log = opts.log ?? console;
  let stopping = false;
  const inflight = new Set<Promise<boolean>>();
  const loops: Promise<void>[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const wakers = new Set<() => void>();

  /** setTimeout for any delay: Node caps a timer at 2^31-1 ms (about 24.8 days), so a longer one is chained. */
  const after = (ms: number, fn: () => void) => {
    const step = Math.min(Math.max(0, ms), MAX_TIMER_MS);
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (stopping) return;
      if (ms > step) after(ms - step, fn);
      else fn();
    }, step);
    timers.add(timer);
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      wakers.add(wake);
    });

  const runOnce = async (t: WorkerTask): Promise<boolean> => {
    const p = (async () => {
      try {
        return (await t.run(now())) === true;
      } catch (err) {
        log.error({ err, task: t.name }, "worker task failed");
        return false;
      }
    })();
    inflight.add(p);
    try {
      return await p;
    } finally {
      inflight.delete(p);
    }
  };

  for (const t of opts.tasks) {
    if (t.everyMs === "continuous") {
      loops.push(
        (async () => {
          while (!stopping) {
            const more = await runOnce(t);
            if (stopping) break;
            // A run that reports more work (a full outbox pass) goes again at once.
            if (!more) await sleep(idleMs);
          }
        })(),
      );
    } else {
      const everyMs = t.everyMs;
      let busy = false;
      const tick = () => {
        if (stopping) return;
        after(everyMs, tick);
        if (busy) return;
        busy = true;
        void runOnce(t).finally(() => {
          busy = false;
        });
      };
      if (t.firstRunDelayMs) {
        const first = t.firstRunDelayMs.bind(t);
        void (async () => {
          let delay = everyMs;
          try {
            delay = await first(now());
          } catch (err) {
            log.error({ err, task: t.name }, "worker task first-run delay failed; using its interval");
          }
          if (!stopping) after(Number.isFinite(delay) ? Math.max(0, delay) : everyMs, tick);
        })();
      } else {
        after(everyMs, tick);
      }
    }
  }

  return {
    async stop() {
      stopping = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const wake of [...wakers]) wake();
      const settled = Promise.allSettled([...loops, ...inflight]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), drainMs);
      });
      const result = await Promise.race([settled.then(() => "done" as const), timeout]);
      clearTimeout(timer);
      if (result === "timeout") log.warn({ running: inflight.size }, "worker drain timed out; closing anyway");
    },
  };
}

/** Node's largest timer delay (2^31-1 ms). A longer delay fires after 1 ms with a TimeoutOverflowWarning. */
export const MAX_TIMER_MS = 2_147_483_647;
/** First reconcile after boot when it is due (or was never recorded): soon, but not in the boot burst. */
export const RECONCILE_BOOT_DELAY_MS = 30_000;
/** First prune after boot. */
export const PRUNE_BOOT_DELAY_MS = 60_000;

export interface ReconcileDeps {
  /** getWatermark decides the first run after boot; without it the first run is RECONCILE_BOOT_DELAY_MS after boot. */
  store: Pick<Store, "setWatermark"> & Partial<Pick<Store, "getWatermark">>;
  /** Open boards re-read from GitHub (DESIGN.md 2.4, step 1). */
  feed: { reconcileAll(): void };
  /** Redelivers GitHub-failed deliveries through the App's delivery API (step 2, D33). Returns the count. */
  redeliverFailed: () => Promise<number>;
  /** Mapping checkers registered by packages (step 3). */
  checkers: MappingChecker[];
  /** Default 6 hours (RECONCILE_INTERVAL_HOURS). */
  intervalMs: number;
  log?: Pick<SyncLogger, "warn" | "error"> & { info?(obj: unknown, msg?: string): void };
}

/**
 * The reconcile task (DESIGN.md 2.4): sends invalidations to open boards, redelivers GitHub-failed
 * deliveries, and re-checks each mapping. Each step runs even when an earlier one fails.
 */
export function reconcileTask(d: ReconcileDeps): WorkerTask {
  const log = d.log ?? console;
  return {
    name: "reconcile",
    everyMs: d.intervalMs,
    /**
     * The first run is due one interval after the last recorded reconcile (the "reconcile" watermark), and
     * never sooner than RECONCILE_BOOT_DELAY_MS after boot, so frequent restarts cannot skip it for good.
     */
    async firstRunDelayMs(now: number) {
      const last = d.store.getWatermark ? await d.store.getWatermark("reconcile") : null;
      if (!last) return RECONCILE_BOOT_DELAY_MS;
      return Math.min(d.intervalMs, Math.max(RECONCILE_BOOT_DELAY_MS, last.reconciledAt + d.intervalMs - now));
    },
    async run(now: number) {
      d.feed.reconcileAll();
      let redelivered = 0;
      try {
        redelivered = await d.redeliverFailed();
      } catch (err) {
        log.error({ err }, "reconcile: redelivering failed deliveries failed");
      }
      for (const checker of d.checkers) {
        try {
          await checker.check(now);
        } catch (err) {
          log.error({ err, kind: checker.kind }, "reconcile: mapping check failed");
        }
      }
      await d.store.setWatermark("reconcile", null, now);
      log.info?.({ redelivered, checkers: d.checkers.length }, "reconcile finished");
    },
  };
}

export interface PruneDeps {
  store: Pick<Store, "prune">;
  retention: { deliveryDays: number; doneJobDays: number; deadJobDays: number; runDays: number };
  log?: Pick<SyncLogger, "warn" | "error"> & { info?(obj: unknown, msg?: string): void };
}

/** Prune (DESIGN.md 6.3), every hour. Logs the counts it returns. */
export function pruneTask(d: PruneDeps): WorkerTask {
  const log = d.log ?? console;
  return {
    name: "prune",
    everyMs: 60 * 60_000,
    firstRunDelayMs: () => PRUNE_BOOT_DELAY_MS,
    async run(now: number) {
      const counts = await d.store.prune({ now, ...d.retention });
      log.info?.(counts, "prune finished");
    },
  };
}

/**
 * The outbox as a continuous task (DESIGN.md 2.1). With drain (the OutboxWorker pool) a run fills slots as
 * they free up and says whether work is left; otherwise it claims one batch and says whether it found any.
 * Either way the scheduler sleeps idleMs only when the queue looked empty.
 */
export function outboxTask(worker: { tick(): Promise<number>; drain?(): Promise<boolean> }): WorkerTask {
  return {
    name: "outbox",
    everyMs: "continuous",
    async run() {
      if (worker.drain) return worker.drain();
      return (await worker.tick()) > 0;
    },
  };
}
