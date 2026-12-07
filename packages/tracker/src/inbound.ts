// The inbound job sink: runs queued tracker webhooks (created, status_changed, commented) with outbox retries (ADR 0005, ADR 0012).
// A job carries ids only (D-d), so everything it needs is read from the tracker and GitHub at run time.
import type { JobEvent, JobEventSink } from "@open-project/sync";
import { handleTicketComment } from "./comments";
import { handleCreated } from "./create";
import { handleStatusChange } from "./update";
import { TrackerError, type InboundEvent, type TrackerAdapter, type TrackerDeps } from "./types";

/** The outbox sink name for queued tracker webhooks. */
export const INBOUND_SINK = "tracker-inbound";

/** The outbox sink named tracker-inbound. Dispatches created and status_changed jobs to create.ts and update.ts. */
export function trackerInboundSink(deps: TrackerDeps): JobEventSink {
  return {
    name: INBOUND_SINK,
    async handle(event: JobEvent): Promise<void> {
      const inbound = inboundFromJob(event);
      // A job this code cannot read is a bad job: logged and dropped, so it does not retry forever.
      if (!inbound) {
        deps.log?.warn({ reason: "not a tracker job" }, "tracker inbound skipped");
        return;
      }
      // A missing adapter is configuration, so the outbox retries once it is set.
      const adapter = deps.adapters[inbound.provider];
      if (!adapter) throw new TrackerError("tracker not configured");
      // The integration's own writes are dropped here, where a tracker call is allowed; the request makes none (C-selfcheck).
      // A failed lookup counts as unknown, so the event is handled.
      if (inbound.actorId !== null && inbound.actorId === (await selfIdOrNull(adapter))) {
        deps.log?.info?.({ provider: inbound.provider, reason: "own write" }, "tracker inbound skipped");
        return;
      }
      if (inbound.kind === "created") await handleCreated(deps, adapter, inbound);
      else if (inbound.kind === "commented") await handleTicketComment(deps, adapter, inbound);
      else await handleStatusChange(deps, adapter, inbound);
    },
  };
}

/** The integration's own account id, or null when it is unknown or the lookup fails. */
async function selfIdOrNull(adapter: TrackerAdapter): Promise<string | null> {
  try {
    return await adapter.selfAccountId();
  } catch {
    return null;
  }
}

/** Rebuilds the inbound event from a queued job's ids and kind ("jira:created" and so on). Null when it is not one. */
export function inboundFromJob(event: JobEvent): InboundEvent | null {
  if (event.subject !== "tracker") return null;
  const nodeId = event.nodeId;
  if (nodeId === null) return null;
  const match = /^(jira|linear):(created|status_changed|commented)$/.exec(event.kind);
  const provider = match?.[1];
  const kind = match?.[2];
  if (provider !== "jira" && provider !== "linear") return null;
  if (kind !== "created" && kind !== "status_changed" && kind !== "commented") return null;
  if (kind === "commented") {
    // The comment's id rides in projectNodeId (intake.ts). Without it the job cannot be done.
    if (!event.projectNodeId) return null;
    return { provider, kind, externalId: nodeId, commentId: event.projectNodeId, actorId: event.contentNodeId, eventKey: event.deliveryId };
  }
  return {
    provider,
    kind,
    externalId: nodeId,
    actorId: event.contentNodeId,
    eventKey: event.deliveryId,
  };
}
