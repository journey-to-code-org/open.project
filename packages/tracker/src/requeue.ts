// Queues the tickets a tracker account created before it was linked (ADR 0012, C-requeue). The link paths in runtime.ts and
// creation (create.ts, when a bind lands while a ticket is being parked) both use it, so each ticket is queued the same way.
import { createHash } from "node:crypto";
import { INBOUND_SINK } from "./inbound";
import type { TrackerDeps, TrackerProvider } from "./types";

/**
 * Queues the tickets an account created before linking, once each (C-requeue, R3-requeue). A pending row leaves only after
 * its job's enqueue has returned, so a store error part way leaves the rest pending for the next link, and the error is
 * rethrown. The delivery id carries the link time (R4-requeue-key): one link run repeated finds its jobs in the ledger and
 * queues nothing new, while a later link of the same account, after an unlink, queues its tickets again. The caller passes
 * the link time the store holds for the account, which is the first one when the same person links again (R5-requeue).
 */
export async function requeuePending(deps: TrackerDeps, provider: TrackerProvider, accountId: string, linkedAt: number): Promise<number> {
  const ids = await deps.store.listTrackerPending(provider, accountId);
  let requeued = 0;
  for (const id of ids) {
    const deliveryId = createHash("sha256").update(`pending|${provider}|${id}|${accountId}|${linkedAt}`).digest("hex");
    const inserted = await deps.store.enqueueEvent({
      deliveryId,
      eventName: `${provider}:created`,
      event: {
        deliveryId,
        kind: `${provider}:created`,
        subject: "tracker",
        action: "created",
        installationId: null,
        owner: null,
        nodeId: id,
        projectNodeId: null,
        contentNodeId: accountId,
        repositoryNodeId: null,
        headSha: null,
      },
      sinks: [INBOUND_SINK],
      // The stored link time: the same instant the account was linked at, so the job is queued at the link.
      now: linkedAt,
    });
    // A duplicate delivery also returns (inserted false), and both outcomes leave the job queued exactly once.
    await deps.store.removeTrackerPending(provider, id);
    if (inserted) requeued += 1;
  }
  return requeued;
}
