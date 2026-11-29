// Tracker status to GitHub Status, for routes with syncStatus (ADR 0012, D54). The write is made as the person who
// linked the tracker account, and only when the link has a board. A tracker status never writes anything else.
import type { ActingGateways } from "@open-project/core";
import type { TrackerProvider } from "@open-project/store";
import { gateFor, isNoAccess, isReauthError } from "./access";
import { RESERVATION_STALE_MS } from "./create";
import { routeExists } from "./routes";
import { categoryForStatusName, optionForCategory } from "./status";
import { TrackerError, type ExternalTicket, type InboundEvent, type TrackerAdapter, type TrackerDeps } from "./types";

/**
 * Sets the linked item's board Status to the ticket's category. `given` is the ticket as the bridge's webhook carried it;
 * Jira and Linear leave it out and the ticket is read back. After a status is written, the link keeps that category
 * (B-f), so the outbound side does not send it back to the tracker.
 */
export async function handleStatusChange(
  deps: TrackerDeps,
  adapter: TrackerAdapter,
  event: InboundEvent,
  given?: ExternalTicket,
): Promise<void> {
  const provider = adapter.provider;
  const link = await deps.store.getTrackerLinkForExternal(provider, event.externalId);
  // No link: nothing is written, whether the creator is still linking or the ticket is not created yet. The creation applies
  // the ticket's current category when it runs (R4-applied-status), so the event is not held back for it (R4-wait).
  if (!link) return skipped(deps, provider, "no link");
  if (!link.syncStatus) return skipped(deps, provider, "sync off");
  // A write needs a configured route with the link's key (D-route, C-route-live), as an outbound send does.
  if (!link.routeKey || !routeExists(deps.routes, link.routeKey)) return skipped(deps, provider, "route no longer configured");
  if (event.actorId === null) return skipped(deps, provider, "no actor");
  const account = await deps.store.getTrackerAccount(provider, event.actorId);
  if (!account) return skipped(deps, provider, "actor not linked");
  const { itemNodeId, projectNodeId } = link;
  // A board link with no item id yet is still being created: its item id is stored after the board status is applied. The status
  // waits for that write, so the outbox retries it (R5-status). Once the window has passed, the board read never succeeded.
  if (itemNodeId === null && projectNodeId !== null && clock(deps) - link.createdAt < RESERVATION_STALE_MS) {
    throw new TrackerError("creation of this ticket is in progress; the status will be applied once it is stored");
  }
  if (itemNodeId === null || projectNodeId === null) return skipped(deps, provider, "no board");
  if (gateFor(deps.repoGates, link.repository)?.denyAutomation) return skipped(deps, provider, "automation denied");

  const ticket = given ?? (adapter.canRead ? await adapter.getTicket(event.externalId) : null);
  if (!ticket) return skipped(deps, provider, "ticket gone");
  const gateways = await actingFor(deps, account.githubId);
  if (!gateways) return skipped(deps, provider, "sign-in expired");

  // A PUBLIC repository needs allowPublic on the link, as a PUBLIC board does (D-allow). It is read as the linked person.
  if (link.repository !== null) {
    const [owner = "", name = ""] = link.repository.split("/");
    const repo = await ifAccessible(deps, provider, "repository", () => gateways.repos.getRepo(owner, name));
    if (!repo) return;
    if (repo.visibility === "PUBLIC" && !link.allowPublic) return skipped(deps, provider, "public repository not allowed");
  }

  const fields = await ifAccessible(deps, provider, "board", () => gateways.projects.getProjectFields(projectNodeId));
  if (!fields) return;
  const statusField = fields.find((f) => f.name === "Status" && f.options !== undefined);
  const statusOptions = statusField?.options;
  if (!statusField || !statusOptions) return skipped(deps, provider, "no status field");
  const option = optionForCategory(statusOptions, ticket.category);
  if (!option) return skipped(deps, provider, "no option for category");

  const item = await ifAccessible(deps, provider, "item", () => gateways.projects.getItem(itemNodeId));
  if (!item) return;
  // Compared by category, not by option id: a same-category move leaves the column the team chose alone (C-same). The link
  // records the category the item is already in, so a later send does not move the ticket back (R3-status).
  const current = item.status ? categoryForStatusName(item.status.name) : null;
  if (current === ticket.category) {
    // See the note on the write below: this write is not behind the outbound claim (R5-inbound-note).
    await deps.store.setTrackerLinkCategory(link.id, ticket.category);
    return skipped(deps, provider, "already set");
  }

  // A write into a PUBLIC board needs allowPublic on the link, copied from the route at creation (D-allow, C-public).
  const publicBoard = await ifAccessible(deps, provider, "board visibility", () => gateways.projects.isPublic(projectNodeId));
  if (publicBoard === null) return;
  if (publicBoard && !link.allowPublic) return skipped(deps, provider, "public board not allowed");

  // A no-access write is logged and dropped. Any other failure propagates, so the outbox retries it.
  const written = await ifAccessible(deps, provider, "status write", async () => {
    await gateways.projects.setStatus(projectNodeId, itemNodeId, statusField.id, option.id);
    return true;
  });
  if (written === null) return;
  // The inbound path records the category without the outbound sink's claim (claimTrackerLinkCategory), so the two can race.
  // At most that repeats one closing comment. The behaviour is kept as it is (R5-inbound-note).
  await deps.store.setTrackerLinkCategory(link.id, ticket.category);
}

/**
 * Runs a GitHub call the linked person may not be allowed to make: a no-access error is logged by name and returns null. A 401
 * means their sign-in no longer works, so the status is skipped with that reason and nothing is retried (R5-reauth). Any other
 * failure propagates, so the outbox retries it.
 */
async function ifAccessible<T>(
  deps: TrackerDeps,
  provider: TrackerProvider,
  reason: string,
  op: () => Promise<T>,
): Promise<T | null> {
  try {
    return await op();
  } catch (err) {
    if (isReauthError(err)) {
      deps.log?.info?.({ provider, reason: "creator must sign in again" }, "tracker status skipped");
      return null;
    }
    if (!isNoAccess(err)) throw err;
    deps.log?.info?.({ provider, reason, error: err instanceof Error ? err.name : "unknown" }, "tracker status skipped");
    return null;
  }
}

/** The linked person's acting gateways, or null when their GitHub sign-in has expired (ReauthRequired). */
async function actingFor(deps: TrackerDeps, githubId: number): Promise<ActingGateways | null> {
  try {
    return await deps.forUser(githubId);
  } catch (err) {
    if (isReauthError(err)) return null;
    throw err;
  }
}

function skipped(deps: TrackerDeps, provider: TrackerProvider, reason: string): void {
  deps.log?.info?.({ provider, reason }, "tracker status skipped");
}

function clock(deps: TrackerDeps): number {
  return (deps.now ?? Date.now)();
}
