// Webhook intake (ADR 0005, ADR 0012). Jira and Linear: verify, parse, queue ids only (D-d); the job runs later. The
// integration's own writes are dropped by the job, not here, so a request makes no tracker call (C-selfcheck). The
// generic bridge is handled in the request (B-b).
import { createHash } from "node:crypto";
import type { TrackerProvider } from "@open-project/store";
import { parseBridgeWebhook } from "./bridge/webhook";
import { handleCreated } from "./create";
import { INBOUND_SINK } from "./inbound";
import { handleStatusChange } from "./update";
import type { InboundEvent, IntakeResult, TrackerAdapter, TrackerDeps } from "./types";

export async function receiveTrackerWebhook(
  deps: TrackerDeps,
  provider: TrackerProvider,
  headers: Record<string, string | undefined>,
  rawBody: string,
): Promise<IntakeResult> {
  const adapter = deps.adapters[provider];
  if (!adapter) return "unconfigured";
  if (!adapter.verifyWebhook(headers, rawBody)) return "unauthorized";
  if (provider === "bridge") return receiveBridge(deps, adapter, rawBody);
  // Parsed here for the shape check only: the adapter receives the raw body.
  try {
    JSON.parse(rawBody);
  } catch {
    return "invalid";
  }

  const event = parseOrNull(adapter, headers, rawBody);
  if (!event) return "ignored";
  const deliveryId = event.kind === "created" ? createdDeliveryId(provider, event.externalId) : event.eventKey;

  const inserted = await deps.store.enqueueEvent({
    deliveryId,
    eventName: `${provider}:${event.kind}`,
    event: {
      deliveryId,
      kind: `${provider}:${event.kind}`,
      subject: "tracker",
      action: event.kind,
      installationId: null,
      owner: null,
      nodeId: event.externalId,
      // A tracker job has no project; a "commented" job keeps the comment's id here (D68). Ids only.
      projectNodeId: event.kind === "commented" ? (event.commentId ?? null) : null,
      contentNodeId: event.actorId,
      repositoryNodeId: null,
      headSha: null,
    },
    sinks: [INBOUND_SINK],
    now: (deps.now ?? Date.now)(),
  });
  return inserted ? "queued" : "duplicate";
}

/**
 * The bridge's synchronous path (B-b). Nothing is queued and no webhook delivery is recorded: the ticket in the body is
 * handled in this request and then dropped. An error from the handlers propagates, so the route answers 503 and the
 * sender sends again. Creation is idempotent: the link is reserved before the GitHub write and completed after it, so a
 * retry finds the reservation and stops (R3-reserve, see create.ts).
 */
async function receiveBridge(deps: TrackerDeps, adapter: TrackerAdapter, rawBody: string): Promise<IntakeResult> {
  const parsed = parseBridgeWebhook(rawBody);
  if (parsed.kind === "invalid") return "invalid";
  if (parsed.kind === "ignored") return "ignored";
  const { event } = parsed;
  if (event.kind === "created") await handleCreated(deps, adapter, event, event.ticket);
  else await handleStatusChange(deps, adapter, event, event.ticket);
  return "processed";
}

/** The adapter's parse, where a throw counts as "not one open.project acts on" (the contract says it never throws). */
function parseOrNull(
  adapter: TrackerAdapter,
  headers: Record<string, string | undefined>,
  rawBody: string,
): InboundEvent | null {
  try {
    return adapter.parseWebhook(headers, rawBody);
  } catch {
    return null;
  }
}

/**
 * The delivery id of a creation: one per ticket, not per delivery, so duplicate deliveries of one creation queue one job
 * (C-deterministic). Status events keep the provider's own delivery key.
 */
export function createdDeliveryId(provider: TrackerProvider, externalId: string): string {
  return createHash("sha256").update(`created|${provider}|${externalId}`).digest("hex");
}
