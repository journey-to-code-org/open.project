// The outbox worker claims jobs under a lease, hands each to its sink, and completes or retries it
// (DESIGN.md 2.1 and 4.2). A job is dead after maxAttempts failures (8 by default).
import type { JobEvent } from "./events";
import type { JobEventSink, Logger } from "./processor";

export interface OutboxJob {
  id: string;
  sink: string;
  /** Attempts including the current one. claimJobs increments it (DESIGN.md 6.2). */
  attempts: number;
  event: JobEvent;
}

/** Same shape as the store's ClaimJobsOptions. sink claims one sink only; excludeSinks skips sinks. */
export interface ClaimOptions {
  limit: number;
  now: number;
  leaseMs: number;
  sink?: string;
  excludeSinks?: string[];
}

export interface OutboxStore {
  claimJobs(o: ClaimOptions): Promise<OutboxJob[]>;
  completeJob(id: string): Promise<void>;
  failJob(id: string, o: { error: string; nextAttemptAt: number; dead: boolean }): Promise<void>;
}

const MAX_BACKOFF_MS = 3_600_000;
const BASE_BACKOFF_MS = 5_000;
const MAX_JITTER_MS = 1_000;

/** min(3600000, 5000 * 2^(attempt - 1)) + jitterMs, where jitterMs is 0 to 1000 (DESIGN.md 2.1). */
export function backoffMs(attempt: number, jitterMs: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError(`attempt must be an integer >= 1, got ${attempt}`);
  if (!Number.isFinite(jitterMs) || jitterMs < 0 || jitterMs > MAX_JITTER_MS) {
    throw new RangeError(`jitterMs must be between 0 and ${MAX_JITTER_MS}, got ${jitterMs}`);
  }
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1)) + jitterMs;
}

/**
 * Text stored in last_error and logs. Fixed text only: a status code when the error carries one, and a
 * short class name otherwise. Messages are never stored, because a sink may put a sealed webhook URL or a
 * token in them (DESIGN.md rule 25, 2.10).
 */
export function sanitizeError(err: unknown): string {
  const status = typeof (err as { status?: unknown } | null)?.status === "number" ? (err as { status: number }).status : null;
  if (status !== null) return `HTTP ${status}`;
  const name = err instanceof Error ? err.name : "Error";
  const safe = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : "Error";
  return safe;
}

export class OutboxWorker {
  private readonly store: OutboxStore;
  private readonly sinks: JobEventSink[];
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly batch: number;
  private readonly resolveSink: ((name: string) => JobEventSink | null | undefined) | undefined;
  private readonly excludeSinks: string[] | undefined;
  private readonly sinkTimeoutMs: number;
  private readonly drainMs: number;
  private readonly pollMs: number;

  /**
   * Defaults: now = Date.now, leaseMs 60 s, maxAttempts 8, batch 20 (DESIGN.md 2.1).
   *
   * - sinks: sinks with a fixed name ("live-feed").
   * - resolveSink: builds a per-channel sink ("discord:<channelId>", "chat:<id>") for a job whose sink is not in
   *   the fixed list. Returning null fails the job as SinkNotRegistered, with a retry.
   * - excludeSinks: sinks this worker never claims. The server passes ["workflow"]: workflow jobs belong to the
   *   workflow task, which is not a sink (DESIGN.md 2.11).
   * - sinkTimeoutMs: a sink call that has not settled by then fails the job as SinkTimeout, with a retry.
   *   Default 3/4 of leaseMs, so the lease never lapses while the call still counts.
   * - drainMs, pollMs: drain() claims new work for up to drainMs, and polls every pollMs while jobs run.
   */
  constructor(o: {
    store: OutboxStore;
    sinks: JobEventSink[];
    log: Logger;
    now?: () => number;
    leaseMs?: number;
    maxAttempts?: number;
    batch?: number;
    resolveSink?: (name: string) => JobEventSink | null | undefined;
    excludeSinks?: string[];
    sinkTimeoutMs?: number;
    drainMs?: number;
    pollMs?: number;
  }) {
    this.store = o.store;
    this.sinks = o.sinks;
    this.resolveSink = o.resolveSink;
    this.excludeSinks = o.excludeSinks && o.excludeSinks.length > 0 ? [...o.excludeSinks] : undefined;
    this.log = o.log;
    this.now = o.now ?? Date.now;
    this.leaseMs = o.leaseMs ?? 60_000;
    this.maxAttempts = o.maxAttempts ?? 8;
    this.batch = o.batch ?? 20;
    this.sinkTimeoutMs = o.sinkTimeoutMs ?? Math.max(1, Math.floor(this.leaseMs * 0.75));
    this.drainMs = o.drainMs ?? 5_000;
    this.pollMs = o.pollMs ?? 1_000;
  }

  /**
   * A bounded pool of `batch` jobs. A slot that frees is filled by a new claim at once, and while jobs run
   * the queue is polled every pollMs, so one slow sink never holds up the rest the way a batch-by-batch
   * tick would. New claims stop after drainMs; in-flight jobs are then awaited (each bounded by
   * sinkTimeoutMs). Resolves true when it stopped with work possibly left, false when the queue was empty.
   */
  async drain(): Promise<boolean> {
    const started = Date.now();
    const running = new Set<Promise<void>>();
    let queueEmpty = false;
    for (;;) {
      const inBudget = Date.now() - started < this.drainMs;
      const free = this.batch - running.size;
      if (inBudget && free > 0) {
        const jobs = await this.claim(free);
        queueEmpty = jobs.length < free;
        for (const job of jobs) {
          const p: Promise<void> = this.runIsolated(job).finally(() => running.delete(p));
          running.add(p);
        }
      }
      if (running.size === 0) {
        if (queueEmpty) return false;
        if (!inBudget) return true;
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const poll = new Promise<void>((resolve) => (timer = setTimeout(resolve, this.pollMs)));
      await Promise.race([...running, poll]);
      clearTimeout(timer);
    }
  }

  private claim(limit: number): Promise<OutboxJob[]> {
    const claim: ClaimOptions = { limit, now: this.now(), leaseMs: this.leaseMs };
    if (this.excludeSinks) claim.excludeSinks = this.excludeSinks;
    return this.store.claimJobs(claim);
  }

  /** runJob with a failing store call logged, never thrown. */
  private async runIsolated(job: OutboxJob): Promise<void> {
    try {
      await this.runJob(job);
    } catch (err) {
      this.log.error({ jobId: job.id, sink: job.sink, err: sanitizeError(err) }, "outbox store call failed");
    }
  }

  /**
   * Runs one pass and resolves with the number of jobs claimed. Jobs run concurrently and each is
   * isolated: one failing sink or store call does not stop the others.
   */
  async tick(): Promise<number> {
    const jobs = await this.claim(this.batch);
    const results = await Promise.allSettled(jobs.map((job) => this.runJob(job)));
    results.forEach((r, i) => {
      if (r.status === "rejected") this.log.error({ jobId: jobs[i]?.id, sink: jobs[i]?.sink, err: sanitizeError(r.reason) }, "outbox store call failed");
    });
    return jobs.length;
  }

  private async runJob(job: OutboxJob): Promise<void> {
    try {
      const sink = this.sinks.find((s) => s.name === job.sink) ?? this.resolveSink?.(job.sink) ?? null;
      if (!sink) {
        const missing = new Error("no sink registered");
        missing.name = "SinkNotRegistered";
        throw missing;
      }
      await this.handleWithTimeout(sink, job.event);
    } catch (err) {
      await this.recordFailure(job, err);
      return;
    }
    await this.store.completeJob(job.id);
  }

  /** The sink call, failed as SinkTimeout after sinkTimeoutMs. The call itself cannot be cancelled. */
  private async handleWithTimeout(sink: JobEventSink, event: JobEvent): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Error("sink timed out");
        err.name = "SinkTimeout";
        reject(err);
      }, this.sinkTimeoutMs);
    });
    try {
      await Promise.race([sink.handle(event), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async recordFailure(job: OutboxJob, err: unknown): Promise<void> {
    const attempt = Math.max(1, job.attempts);
    const dead = attempt >= this.maxAttempts;
    const error = sanitizeError(err);
    const nextAttemptAt = this.now() + backoffMs(attempt, Math.floor(Math.random() * (MAX_JITTER_MS + 1)));
    await this.store.failJob(job.id, { error, nextAttemptAt, dead });
    this.log.warn({ jobId: job.id, sink: job.sink, attempts: attempt, dead, error }, dead ? "outbox job dead" : "outbox job retry scheduled");
  }
}
