// Comment sync between a GitHub issue or discussion and its linked ticket (ADR 0012, amendment D68). Off unless the
// link's route has syncComments.
//
// - A new GitHub comment is read as the link's creator (ADR 0003) and posted to the ticket by the integration account,
//   with a link back to the comment.
// - A new ticket comment is posted on GitHub as the GitHub person linked to the comment's author. A comment by someone
//   who hasn't linked their tracker account is not copied: nothing is ever posted on GitHub in someone else's name.
//
// Each copy is claimed first (migration 015), so a retried job or a redelivered webhook posts it once. A copy carries a
// marker, so it is never copied back.
import type { JobEvent } from "@open-project/sync";
import { gateFor, isReauthError } from "./access";
import { trackerLinkId } from "./link";
import { routeByKey } from "./routes";
import { TrackerError, type InboundEvent, type TrackerAdapter, type TrackerDeps, type TrackerLink, type TrackerProvider } from "./types";

/** Ends every comment posted on GitHub from a ticket. A GitHub comment carrying it is never copied to the ticket. */
export const FROM_TRACKER_MARKER = "<!-- open.project:from-tracker -->";
/** Starts every comment posted to a ticket from GitHub. A ticket comment starting with it is never copied to GitHub. */
export const FROM_GITHUB_PREFIX = "Comment on GitHub:";

const TRACKER_NAMES: Record<TrackerProvider, string> = { jira: "Jira", linear: "Linear", bridge: "the tracker" };
const MAX_TO_GITHUB = 60_000;
const MAX_TO_TRACKER = 30_000;

export type CommentResult = "sent" | { skipped: string };

/** GitHub comment subjects that reach the ticket. */
export function isCommentEvent(event: JobEvent): boolean {
  return (event.subject === "issue_comment" || event.subject === "discussion_comment") && event.action === "created";
}

/** The text a ticket gets for a GitHub comment: where it is, then what it says, cut to fit. */
export function textForTracker(body: string, url: string): string {
  const text = `${FROM_GITHUB_PREFIX} ${url}\n\n${body.trim()}`;
  return text.length > MAX_TO_TRACKER ? `${text.slice(0, MAX_TO_TRACKER - 40)}\n\n… (continued on GitHub)` : text;
}

/** The body GitHub gets for a ticket comment: what it says, then where it came from, and the marker. */
export function bodyForGitHub(text: string, link: Pick<TrackerLink, "provider" | "externalKey" | "externalUrl">): string {
  const clipped = text.trim().length > MAX_TO_GITHUB ? `${text.trim().slice(0, MAX_TO_GITHUB)}\n\n… (continued in ${TRACKER_NAMES[link.provider]})` : text.trim();
  return `${clipped}\n\n<sub>From [${link.externalKey}](${link.externalUrl}) in ${TRACKER_NAMES[link.provider]}.</sub>\n${FROM_TRACKER_MARKER}`;
}

/** A GitHub comment goes to the ticket, as read by the link's creator. Called by the link's sink for comment events. */
export async function deliverCommentToTracker(deps: TrackerDeps, link: TrackerLink, event: JobEvent, adapter: TrackerAdapter): Promise<CommentResult> {
  if (!isCommentEvent(event) || !event.nodeId) return { skipped: "not a new comment" };
  if (!routeByKey(deps.routes, link.routeKey)?.syncComments) return { skipped: "route does not sync comments" };
  if (gateFor(deps.repoGates, link.repository)?.denyAutomation) return { skipped: "automation denied" };
  let comment;
  try {
    comment = await (await deps.forUser(link.createdBy)).comments.get(event.nodeId);
  } catch (err) {
    if (isReauthError(err)) return { skipped: "creator must sign in again" };
    throw err;
  }
  if (!comment) return { skipped: "comment not readable" };
  if (comment.body.includes(FROM_TRACKER_MARKER)) return { skipped: "came from the tracker" };
  if (!comment.body.trim()) return { skipped: "empty comment" };
  if (!(await deps.store.claimTrackerComment(link.id, "to_tracker", event.nodeId))) return { skipped: "already copied" };
  try {
    await adapter.comment(link.externalId, textForTracker(comment.body, comment.url));
  } catch (err) {
    await deps.store.releaseTrackerComment(link.id, "to_tracker", event.nodeId);
    throw err;
  }
  return "sent";
}

/** A ticket comment goes to GitHub as the GitHub person linked to its author. Called by the inbound sink. */
export async function handleTicketComment(deps: TrackerDeps, adapter: TrackerAdapter, inbound: InboundEvent): Promise<CommentResult> {
  const result = await copyTicketComment(deps, adapter, inbound);
  if (result !== "sent") deps.log?.info?.({ provider: inbound.provider, reason: result.skipped }, "tracker comment skipped");
  return result;
}

async function copyTicketComment(deps: TrackerDeps, adapter: TrackerAdapter, inbound: InboundEvent): Promise<CommentResult> {
  const commentId = inbound.commentId;
  if (!commentId) return { skipped: "no comment id" };
  const link = await deps.store.getTrackerLink(trackerLinkId(inbound.provider, inbound.externalId));
  if (!link) return { skipped: "ticket not linked" };
  if (!routeByKey(deps.routes, link.routeKey)?.syncComments) return { skipped: "route does not sync comments" };
  if (link.githubKind === "draft" || !link.contentNodeId || !link.repository) return { skipped: "drafts have no comments" };
  if (gateFor(deps.repoGates, link.repository)?.denyAutomation) return { skipped: "automation denied" };
  if (!inbound.actorId) return { skipped: "author unknown" };
  const account = await deps.store.getTrackerAccount(inbound.provider, inbound.actorId);
  if (!account) return { skipped: "author not linked" };

  let gw;
  try {
    gw = await deps.forUser(account.githubId);
  } catch (err) {
    if (isReauthError(err)) return { skipped: "author must sign in again" };
    throw err;
  }
  // A public repository takes a copy only when the route allows public writes (D55), as creation does.
  const [owner, name] = link.repository.split("/");
  const repo = await gw.repos.getRepo(owner!, name!);
  if (repo.visibility === "PUBLIC" && !link.allowPublic) return { skipped: "public repository not allowed" };

  if (!(await deps.store.claimTrackerComment(link.id, "to_github", commentId))) return { skipped: "already copied" };
  try {
    const comment = await adapter.getComment(link.externalId, commentId);
    const text = comment?.text.trim() ?? "";
    if (!comment || !text || text.startsWith(FROM_GITHUB_PREFIX)) {
      await deps.store.releaseTrackerComment(link.id, "to_github", commentId);
      return { skipped: !comment ? "comment is gone" : !text ? "empty comment" : "came from GitHub" };
    }
    const body = bodyForGitHub(text, link);
    if (link.githubKind === "issue") await gw.issues.addComment(link.contentNodeId, body);
    else await gw.discussions.comment(link.contentNodeId, body);
  } catch (err) {
    await deps.store.releaseTrackerComment(link.id, "to_github", commentId);
    if (isReauthError(err)) return { skipped: "author must sign in again" };
    throw err instanceof Error ? err : new TrackerError("comment copy failed", null);
  }
  return "sent";
}
