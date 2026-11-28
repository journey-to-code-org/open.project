import type { DomainEvent } from "./events";
import { normalizeWebhook } from "./normalize";

export interface DeliveryLedger {
  /** Record a delivery id. Resolves true the first time it is seen, false for duplicates. */
  markDelivery(deliveryId: string): Promise<boolean>;
}

/** Something that reacts to events: the web live feed, Discord notifications, etc. */
export interface EventSink {
  name: string;
  handle(event: DomainEvent): Promise<void> | void;
}

export interface Logger {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export type ProcessResult = "ignored" | "duplicate" | "dispatched";

/**
 * The integration engine's spine (plan §5):
 *   webhook → normalize → dedupe by delivery id → fan out to every sink.
 *
 * Sinks are isolated: one failing (say Discord is down) never blocks the others or makes
 * GitHub retry a delivery the rest already handled. Sinks never write back to GitHub in
 * response to an event (ADR 0004), which is what rules out sync loops by construction.
 */
export class EventProcessor {
  private readonly sinks: EventSink[] = [];

  constructor(
    private readonly ledger: DeliveryLedger,
    private readonly log: Logger = console,
  ) {}

  use(sink: EventSink): this {
    this.sinks.push(sink);
    return this;
  }

  async process(eventName: string, deliveryId: string, payload: Record<string, unknown>): Promise<ProcessResult> {
    const event = normalizeWebhook(eventName, deliveryId, payload);
    if (!event) return "ignored";
    if (!(await this.ledger.markDelivery(deliveryId))) return "duplicate";
    await this.dispatch(event);
    return "dispatched";
  }

  async dispatch(event: DomainEvent): Promise<void> {
    const results = await Promise.allSettled(this.sinks.map(async (s) => s.handle(event)));
    results.forEach((r, i) => {
      if (r.status === "rejected") this.log.error({ err: r.reason, sink: this.sinks[i]?.name, kind: event.kind }, "event sink failed");
    });
  }
}
