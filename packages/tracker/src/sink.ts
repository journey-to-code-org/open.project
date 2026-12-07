// The outbound sink: GitHub changes move the linked ticket's status category, and closed, merged, answered or reopened
// changes get a short comment (ADR 0012, D-e). It reads GitHub as the link's creator and never writes to GitHub (ADR 0004).
import { deliverCommentToTracker, isCommentEvent } from "./comments";
import type { ActingGateways } from "@open-project/core";
import type { TrackerLink } from "@open-project/store";
import type { JobEvent, JobEventSink } from "@open-project/sync";
import { gateFor, isNoAccess, isReauthError } from "./access";
import { routeExists } from "./routes";
import { categoryForStatusName } from "./status";
import {
  TrackerError,
  type StatusCategory,
  type TrackerDeps,
  type TransitionContext,
  type TransitionReason,
} from "./types";

export const TRACKER_SINK_PREFIX = "tracker:";

const HEX_ID = /^[0-9a-f]{64}$/;

/** What the creator can see of the GitHub item, reduced to what the sink acts on. No titles or bodies. */
interface Snapshot {
  kind: "issue" | "pull_request" | "discussion" | "draft";
  number: number | null;
  url: string | null;
  closed: boolean;
  merged: boolean;
  answered: boolean;
  statusName: string | null;
}

/** The sink for one link, named tracker:<linkId>. */
export function trackerLinkSink(deps: TrackerDeps, linkId: string): JobEventSink {
  return {
    name: `${TRACKER_SINK_PREFIX}${linkId}`,
    async handle(event: JobEvent): Promise<void> {
      const result = await deliverToTracker(deps, linkId, event);
      if (result !== "sent") deps.log?.info?.({ reason: result.skipped }, "tracker link skipped");
    },
  };
}

/**
 * Reads GitHub as the link's creator, then moves the ticket when its category differs. Never writes to GitHub.
 * Jira and Linear are asked for the ticket's category first. A bridge ticket cannot be read back, so the link's last
 * category decides what changed, and the bridge gets the GitHub side of the change (B-d).
 */
export async function deliverToTracker(
  deps: TrackerDeps,
  linkId: string,
  event: JobEvent,
): Promise<"sent" | { skipped: string }> {
  // A link acts only while its creator still holds the tracker account and a configured route has its key (C-unlink,
  // C-route-live). Both are checked before any work.
  const link = await deps.store.getTrackerLink(linkId);
  if (!link) return { skipped: "link removed" };
  if (!link.routeKey || !routeExists(deps.routes, link.routeKey)) return { skipped: "route no longer configured" };
  if (!(await creatorStillLinked(deps, link))) return { skipped: "creator no longer linked" };
  // A new comment on the item goes to the ticket on a syncComments route (D68), and moves no status.
  if (isCommentEvent(event)) {
    const commentAdapter = deps.adapters[link.provider];
    if (!commentAdapter) throw new TrackerError("tracker not configured");
    return deliverCommentToTracker(deps, link, event, commentAdapter);
  }
  const tracked = event.subject === "project_item" || event.subject === "issue" || event.subject === "discussion";
  if (!tracked || event.nodeId === null) return { skipped: "subject not tracked" };
  // A repository that denies automation gets no tracker call at all, as the status path checks it (R5-gate).
  if (gateFor(deps.repoGates, link.repository)?.denyAutomation) return { skipped: "automation denied" };

  const gateways = await actingFor(deps, link.createdBy);
  if (!gateways) return { skipped: "creator must sign in again" };
  let snapshot: Snapshot | { skipped: string };
  try {
    snapshot = await readSnapshot(link, gateways);
  } catch (err) {
    // A 401 from the creator's GitHub read: their sign-in no longer works. Nothing is retried (R5-reauth).
    if (isReauthError(err)) return { skipped: "creator must sign in again" };
    throw err;
  }
  if ("skipped" in snapshot) return snapshot;

  const desired = desiredCategory(snapshot, event.action);
  if (desired === null) return { skipped: "no status to follow" };

  const adapter = deps.adapters[link.provider];
  if (!adapter) throw new TrackerError("tracker not configured");
  // What the link last sent: null until the first send. Every check that can skip runs before any write (C-comment).
  const previous = link.lastCategory ?? null;
  let needsMove: boolean;
  if (adapter.canRead) {
    const before = await adapter.getTicket(link.externalId);
    if (!before) return { skipped: "ticket is gone" };
    if (previous === desired && before.category === desired) return { skipped: "already in that category" };
    needsMove = before.category !== desired;
  } else {
    // A bridge ticket cannot be read back, so the recorded category decides what changed (B-d).
    if (previous === desired) return { skipped: "already in that category" };
    needsMove = true;
  }

  // The claim comes before any write (R3-sink): only the send that moves the recorded category from previous to desired goes
  // on, so two sends of one link cannot both post the comment. A send that fails gives the claim back, so the retry runs
  // again (C-comment).
  if (!(await deps.store.claimTrackerLinkCategory(link.id, previous, desired))) {
    return { skipped: "another send is recording this change" };
  }
  let moved: "changed" | "unchanged" | "missing" = "unchanged";
  try {
    if (needsMove) moved = await adapter.moveToCategory(link.externalId, desired, contextFor(snapshot, previous, desired, event.action));
    if (moved !== "missing") {
      // The comment is decided from the recorded category, and a reopen is named only by the reopened action (R3-sink).
      const commentDue = previous !== desired && (desired === "done" || previous === "done");
      const text = commentDue ? commentFor(snapshot, previous, desired, event.action) : null;
      if (text !== null) await adapter.comment(link.externalId, text);
    }
  } catch (err) {
    // The claim is given back, so the retry runs again. A failure to give it back is logged by name and does not replace the
    // original error, which always propagates (R5-release).
    try {
      await deps.store.claimTrackerLinkCategory(link.id, desired, previous);
    } catch (releaseErr) {
      deps.log?.warn({ provider: link.provider, reason: "claim not given back", error: releaseErr instanceof Error ? releaseErr.name : "Error" }, "tracker link");
    }
    throw err;
  }
  if (moved === "missing") {
    // The ticket went missing before anything changed, so the claim is given back.
    await deps.store.claimTrackerLinkCategory(link.id, desired, previous);
    return { skipped: "ticket is gone" };
  }
  return "sent";
}

/** The link id inside a tracker:<linkId> sink name, or null. */
export function trackerLinkIdFromName(name: string): string | null {
  if (!name.startsWith(TRACKER_SINK_PREFIX)) return null;
  const id = name.slice(TRACKER_SINK_PREFIX.length);
  return HEX_ID.test(id) ? id : null;
}

/**
 * The category the GitHub item says now (C-status, D-status). Closed, merged or answered is done. A board status maps by
 * its name. With neither, an open item or discussion has no category, so nothing is moved, except after a reopen, which
 * is todo. Null means there is nothing to follow.
 */
function desiredCategory(snapshot: Snapshot, action: string): StatusCategory | null {
  if (snapshot.closed || snapshot.merged || snapshot.answered) return "done";
  if (snapshot.statusName !== null) return categoryForStatusName(snapshot.statusName);
  return action === "reopened" ? "todo" : null;
}

/** The creator must still hold an account for the link's tracker, so an unlink stops the link acting for them (C-unlink). */
async function creatorStillLinked(deps: TrackerDeps, link: TrackerLink): Promise<boolean> {
  const accounts = await deps.store.trackerAccountsForGithubId(link.createdBy);
  return accounts.some((account) => account.provider === link.provider);
}

/** Reads the item, issue or discussion as the creator. A read the creator cannot make skips the link. */
async function readSnapshot(link: TrackerLink, gateways: ActingGateways): Promise<Snapshot | { skipped: string }> {
  if (link.itemNodeId !== null) {
    const itemId = link.itemNodeId;
    const item = await readable(() => gateways.projects.getItem(itemId));
    if (!item) return { skipped: "creator cannot read the item" };
    if (item.project.id !== link.projectNodeId) return { skipped: "item is on another board" };
    const statusName = item.status?.name ?? null;
    const content = item.content;
    if (content.type === "REDACTED") return { skipped: "redacted" };
    if (content.type === "DRAFT_ISSUE") {
      return { kind: "draft", number: null, url: null, closed: false, merged: false, answered: false, statusName };
    }
    if (content.type === "PULL_REQUEST") {
      return {
        kind: "pull_request",
        number: content.number,
        url: content.url,
        closed: content.state === "CLOSED" || content.state === "MERGED",
        merged: content.state === "MERGED",
        answered: false,
        statusName,
      };
    }
    return {
      kind: "issue",
      number: content.number,
      url: content.url,
      closed: content.state === "CLOSED",
      merged: false,
      answered: false,
      statusName,
    };
  }

  const contentId = link.contentNodeId;
  if (contentId === null) return { skipped: "link has no content" };
  if (link.githubKind === "discussion") {
    const discussion = await readable(() => gateways.discussions.getByNodeId(contentId));
    if (!discussion) return { skipped: "creator cannot read the discussion" };
    return {
      kind: "discussion",
      number: discussion.number,
      url: discussion.url,
      closed: discussion.state === "CLOSED" || discussion.answered,
      merged: false,
      answered: discussion.answered,
      statusName: null,
    };
  }
  const issue = await readable(() => gateways.issues.getByNodeId(contentId));
  if (!issue) return { skipped: "creator cannot read the issue" };
  return {
    kind: "issue",
    number: issue.number,
    url: issue.url,
    closed: issue.state === "CLOSED",
    merged: false,
    answered: false,
    statusName: null,
  };
}

const KIND_LABEL: Record<"issue" | "pull_request" | "discussion", string> = {
  issue: "issue",
  pull_request: "pull request",
  discussion: "discussion",
};

/**
 * Why the category moved, for the bridge's receiver (B-g). A close, merge or answer names itself. A reopen is named only when the
 * event's action is "reopened" (R5-reason): a board move off done on an open item is a status change, not a reopen.
 */
function reasonFor(snapshot: Snapshot, before: StatusCategory | null, after: StatusCategory, action: string): TransitionReason {
  if (snapshot.merged) return "merged";
  if (snapshot.answered) return "answered";
  if (snapshot.closed) return "closed";
  if (action === "reopened" && before === "done" && after !== "done") return "reopened";
  return "status";
}

/** The GitHub side of a category change: the reason, and the item's kind, number and URL. No title. */
function contextFor(snapshot: Snapshot, before: StatusCategory | null, after: StatusCategory, action: string): TransitionContext {
  return {
    reason: reasonFor(snapshot, before, after, action),
    github: { kind: snapshot.kind, number: snapshot.number, url: snapshot.url },
  };
}

/**
 * The fixed comment for a closing or reopening change (D-e). Drafts never get one. The text carries the kind, the
 * number and the URL only: no title and no body. `before` is the category before this change, or null when unknown.
 * A reopened comment needs the reopened action, so a board move off done on an open item posts nothing (R3-sink).
 */
function commentFor(snapshot: Snapshot, before: StatusCategory | null, after: StatusCategory, action: string): string | null {
  if (snapshot.kind === "draft" || snapshot.number === null || snapshot.url === null) return null;
  const label = KIND_LABEL[snapshot.kind];
  const head = `GitHub ${label} #${snapshot.number}`;
  if (snapshot.closed || snapshot.merged) {
    const verb = snapshot.merged ? "was merged" : snapshot.answered ? "was answered" : "was closed";
    return `${head} ${verb}: ${snapshot.url}`;
  }
  if (action === "reopened" && before === "done" && after !== "done") return `${head} was reopened: ${snapshot.url}`;
  return null;
}

/** A read the creator cannot make returns null (no access or not found); any other error propagates. */
async function readable<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (isNoAccess(err)) return null;
    throw err;
  }
}

/** The creator's acting gateways, or null when their GitHub sign-in has expired (ReauthRequired). */
async function actingFor(deps: TrackerDeps, githubId: number): Promise<ActingGateways | null> {
  try {
    return await deps.forUser(githubId);
  } catch (err) {
    if (isReauthError(err)) return null;
    throw err;
  }
}
