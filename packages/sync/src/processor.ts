import type { JobEvent } from "./events";
import { normalizeJobWebhook, sinksFor } from "./normalize";
import { notificationTargets } from "./recipients";

export interface Logger {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  info?(obj: unknown, msg?: string): void;
}

// ---- Job pipeline (DESIGN.md 2.1 and 4.2). ----
// The legacy inline EventProcessor and markDelivery ledger are gone. The DESIGN.md names (EventSink,
// ProcessResult, EventProcessor) are exported as aliases of the Job-prefixed names below.

/**
 * The transactional outbox (DESIGN.md 2.1, 6.2). Same signature as Store.enqueueEvent. Resolves false
 * when the delivery already exists, and then writes no job rows.
 */
export interface Outbox {
  enqueue(input: { deliveryId: string; eventName: string; event: JobEvent; sinks: string[]; now: number }): Promise<boolean>;
}

/** A sink receives job events. Sinks never write to GitHub (ADR 0004). */
export interface JobEventSink {
  readonly name: string;
  handle(event: JobEvent): Promise<void>;
}

/** DESIGN.md 4.2 name for JobEventSink. */
export type EventSink = JobEventSink;

/** "queued": the delivery was written to the outbox; no sink has run yet (DESIGN.md 2.1). */
export type JobProcessResult = "ignored" | "duplicate" | "queued";

/** DESIGN.md 4.2 name for JobProcessResult. */
export type ProcessResult = JobProcessResult;

/**
 * Expands the base sink names from sinksFor into concrete job sinks. The implementation reads the
 * channel mappings and enabled rules from the store, so a job exists per channel and a retry resends
 * only the failing one (DESIGN.md 3.2, R critic 3 item 21). Expansion happens before the outbox write, not in
 * the same transaction. A mapping created in between is picked up by the next event.
 *
 * Concrete names: "live-feed", "workflow", "installation", "discord:<channelId>" and "chat:<id>" (DESIGN.md 6.1),
 * "tracker:<linkId>" (the SHA-256 hex id of a tracker link) and "tracker-inbound" (ADR 0012).
 */
export interface SinkResolver {
  resolve(event: JobEvent, base: string[]): Promise<string[]>;
}

export interface JobEventProcessorOptions {
  /** Without a resolver, only "live-feed" is enqueued: no channel mappings are known. */
  resolver?: SinkResolver;
  now?: () => number;
  /**
   * Updates the store's installation state for an installation event (DESIGN.md 3.2). It must be
   * idempotent: it runs twice. It is called once right after the outbox write, so the update is visible
   * at once; and the same outbox write also records an "installation" job (INSTALLATION_SINK), which
   * the outbox worker runs with retries through installationSink(lifecycle). An inline failure is
   * logged and does not change the result; the job still carries the update, so a transient error
   * after the delivery is recorded no longer loses it.
   */
  lifecycle?: (event: JobEvent) => Promise<void>;
  /**
   * Turns mentioned logins into the GitHub ids of open.project's own users (ADR 0015). Without it, mentions notify
   * nobody. A failure fails the webhook, so GitHub sends it again.
   */
  recipients?: { idsForLogins(logins: string[]): Promise<number[]> };
}

/** The outbox sink that carries installation lifecycle updates durably. */
export const INSTALLATION_SINK = "installation";

/** The sink the outbox worker runs for INSTALLATION_SINK jobs. Failures retry with the outbox backoff. */
export function installationSink(lifecycle: (event: JobEvent) => Promise<void>): JobEventSink {
  return {
    name: INSTALLATION_SINK,
    async handle(event: JobEvent) {
      if (event.subject === "installation") await lifecycle(event);
    },
  };
}

// A tracker link id is a SHA-256 hex digest (ADR 0012), so a tracker sink name has exactly that shape.
// A push sink is named for the GitHub user id it notifies (ADR 0015).
const CONCRETE_SINK = /^(live-feed|workflow|installation|tracker-inbound|discord:[^\s]+|chat:[^\s]+|tracker:[0-9a-f]{64}|push:[1-9][0-9]{0,14})$/;

/**
 * Records the delivery and its per-sink jobs in one outbox call. It never runs a sink, so the webhook
 * route answers before any Discord, chat or live-feed work happens (DESIGN.md 2.1, rule 12).
 */
export class JobEventProcessor {
  private readonly resolver: SinkResolver | undefined;
  private readonly now: () => number;
  private readonly lifecycle: ((event: JobEvent) => Promise<void>) | undefined;
  private readonly recipients: JobEventProcessorOptions["recipients"];

  constructor(
    private readonly outbox: Outbox,
    private readonly log: Logger = console,
    options: JobEventProcessorOptions = {},
  ) {
    this.resolver = options.resolver;
    this.now = options.now ?? Date.now;
    this.lifecycle = options.lifecycle;
    this.recipients = options.recipients;
  }

  async process(eventName: string, deliveryId: string, payload: Record<string, unknown>): Promise<JobProcessResult> {
    const normalized = normalizeJobWebhook(eventName, deliveryId, payload);
    if (!normalized) return "ignored";
    const notify = await this.notifyFor(eventName, payload);
    const routed: JobEvent = notify ? { ...normalized, notify } : normalized;
    const sinks = await this.expandSinks(routed);
    // Who was notified is not part of the stored event: each push job carries its person in the sink name.
    const event = normalized;
    // The lifecycle update rides in the same transaction as the delivery row, as a job with retries.
    if (event.subject === "installation" && this.lifecycle && !sinks.includes(INSTALLATION_SINK)) sinks.push(INSTALLATION_SINK);
    const inserted = await this.outbox.enqueue({ deliveryId, eventName, event, sinks, now: this.now() });
    if (!inserted) {
      this.log.info?.({ eventName, deliveryId }, "duplicate webhook delivery");
      return "duplicate";
    }
    if (event.subject === "installation" && this.lifecycle) {
      try {
        await this.lifecycle(event);
      } catch (err) {
        this.log.error({ err: err instanceof Error ? err.name : "Error", deliveryId, kind: event.kind }, "installation lifecycle update failed");
      }
    }
    return "queued";
  }

  /** The people a personal notification would go to, without whoever did it (ADR 0015). */
  private async notifyFor(eventName: string, payload: Record<string, unknown>): Promise<JobEvent["notify"] | null> {
    const targets = notificationTargets(eventName, payload);
    if (!targets) return null;
    const mentioned = targets.mentionLogins.length && this.recipients ? await this.recipients.idsForLogins(targets.mentionLogins) : [];
    const userIds = [...new Set([...targets.userIds, ...mentioned])].filter((id) => id !== targets.actorId);
    return userIds.length ? { category: targets.category, userIds } : null;
  }

  /** Resolves base names to concrete sink names. Throws on a malformed name, so a bad resolver fails loudly. */
  private async expandSinks(event: JobEvent): Promise<string[]> {
    const base = sinksFor(event);
    const resolved = this.resolver ? await this.resolver.resolve(event, base) : base.filter((n) => n === "live-feed");
    const unique = [...new Set(resolved)];
    for (const name of unique) {
      if (!CONCRETE_SINK.test(name)) throw new Error(`invalid sink name from resolver: ${name.slice(0, 40)}`);
    }
    return unique;
  }
}

/** DESIGN.md 4.2 name for JobEventProcessor. */
export { JobEventProcessor as EventProcessor };
