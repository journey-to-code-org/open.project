// The tracker runtime: wires the sinks, intake and linking together (ADR 0012). main.ts and the routes use only the
// TrackerRuntime members.
import type { TrackerProvider } from "@open-project/store";
import type { JobEvent, JobEventSink } from "@open-project/sync";
import { INBOUND_SINK, trackerInboundSink } from "./inbound";
import { receiveTrackerWebhook } from "./intake";
import { requeuePending } from "./requeue";
import { TRACKER_SINK_PREFIX, trackerLinkIdFromName, trackerLinkSink } from "./sink";
import { TrackerError, type TrackerDeps, type TrackerRuntime } from "./types";

const PROVIDER_ORDER: TrackerProvider[] = ["jira", "linear", "bridge"];

/** The 409 message for a tracker account that another GitHub account already holds (C-rebind). */
const ALREADY_LINKED = "That tracker account is already linked to another GitHub account.";

/**
 * Binds a tracker account to a GitHub person, then queues the tickets that account created before linking (ADR 0012).
 * A link is never re-pointed: an account that someone else holds is refused with 409, and its owner must unlink first.
 * The store's conditional write is the only check (R3-bind), so two people cannot both win the same account.
 */
async function bindAccount(
  deps: TrackerDeps,
  githubId: number,
  provider: TrackerProvider,
  externalAccountId: string,
): Promise<{ provider: TrackerProvider; requeued: number }> {
  const linkedAt = (deps.now ?? Date.now)();
  const bound = await deps.store.setTrackerAccount({ provider, externalAccountId, githubId, linkedAt });
  if (!bound) throw new TrackerError(ALREADY_LINKED, 409);
  // The store keeps the first linkedAt when the same person links again, so the requeue key is the stored link time, not
  // this call's clock. Keying on this call's clock would queue a second delivery for the same parked tickets (R5-requeue).
  const stored = await deps.store.getTrackerAccount(provider, externalAccountId);
  const requeued = await requeuePending(deps, provider, externalAccountId, stored?.linkedAt ?? linkedAt);
  return { provider, requeued };
}

export function createTracker(deps: TrackerDeps): TrackerRuntime {
  const inboundSink = trackerInboundSink(deps);
  const providers = PROVIDER_ORDER.filter((provider) => deps.adapters[provider] !== undefined);

  return {
    providers,
    inboundSink,
    receive: (provider, headers, rawBody) => receiveTrackerWebhook(deps, provider, headers, rawBody),

    sinkFor(name: string): JobEventSink | null {
      if (name === INBOUND_SINK) return inboundSink;
      const linkId = trackerLinkIdFromName(name);
      return linkId === null ? null : trackerLinkSink(deps, linkId);
    },

    async sinkNames(event: JobEvent): Promise<string[]> {
      // Comments on a linked issue or discussion find its link through contentNodeId, the item they are on (D68).
      const tracked =
        event.subject === "project_item" || event.subject === "issue" || event.subject === "discussion" || event.subject === "issue_comment" || event.subject === "discussion_comment";
      if (!tracked) return [];
      const ids = [event.nodeId, event.contentNodeId].filter((id): id is string => id !== null);
      if (ids.length === 0) return [];
      const links = await deps.store.trackerLinksForNodes(ids);
      return [...new Set(links.map((link) => `${TRACKER_SINK_PREFIX}${link.id}`))];
    },

    async peekLink(code: string): Promise<{ provider: TrackerProvider; displayName: string } | null> {
      const info = await deps.store.peekTrackerLinkCode(code);
      return info ? { provider: info.provider, displayName: info.displayName } : null;
    },

    async confirmLink(githubId: number, code: string): Promise<{ provider: TrackerProvider; requeued: number } | null> {
      const info = await deps.store.consumeTrackerLinkCode(code);
      if (!info) return null;
      return bindAccount(deps, githubId, info.provider, info.externalAccountId);
    },

    async accountsFor(githubId: number): Promise<{ provider: TrackerProvider; linkedAt: number }[]> {
      const accounts = await deps.store.trackerAccountsForGithubId(githubId);
      return accounts.map((account) => ({ provider: account.provider, linkedAt: account.linkedAt }));
    },

    unlink: (githubId, provider) => deps.store.deleteTrackerAccountsFor(githubId, provider),

    async linkWithIdentity(githubId: number, identity: { provider: TrackerProvider; externalAccountId: string }) {
      return bindAccount(deps, githubId, identity.provider, identity.externalAccountId);
    },
    async cancelLink(code: string): Promise<void> {
      // Spends the code and links nothing. A dead or unknown code is a no-op.
      await deps.store.consumeTrackerLinkCode(code);
    },
  };
}
