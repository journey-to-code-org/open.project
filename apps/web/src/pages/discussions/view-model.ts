// Pure rules for the discussion pages (WP-WEB-DISCUSSIONS). No React and no DOM, so view-model.test.ts runs in node.
import type { CommentInfo, PollInfo, RepoInfo } from "@open-project/core";
import type { CloseReason, DiscussionView } from "../../api/discussions";
import { ApiError } from "../../api/client";

export interface PollRow {
  id: string;
  text: string;
  votes: number;
  /** Whole percent of all votes, 0 when nobody has voted. */
  percent: number;
  /** True when the viewer voted for this option (DiscussionPollOption.viewerHasVoted). */
  isViewerChoice: boolean;
  /** True for the option(s) with the most votes, once there is at least one vote. */
  isLeading: boolean;
}

/** Options with vote shares. Never divides by zero; a count above the total is capped at 100 percent. */
export function pollRows(poll: Pick<PollInfo, "totalVotes" | "options">): PollRow[] {
  const options = poll.options;
  const total = Math.max(poll.totalVotes, 0);
  const top = options.reduce((max, o) => Math.max(max, o.votes), 0);
  return options.map((o) => ({
    id: o.id,
    text: o.text,
    votes: o.votes,
    percent: total === 0 ? 0 : Math.min(100, Math.round((o.votes / total) * 100)),
    isViewerChoice: o.viewerHasVoted === true,
    isLeading: top > 0 && o.votes === top,
  }));
}

export function voteCountText(n: number): string {
  return n === 1 ? "1 vote" : `${n} votes`;
}

/** Why the vote button is disabled, or null when the viewer may vote (viewerCanVote is GitHub's answer). */
export function voteBlockReason(poll: Pick<PollInfo, "viewerCanVote" | "viewerHasVoted">): string | null {
  if (poll.viewerHasVoted) return "You have voted in this poll.";
  if (!poll.viewerCanVote) return "You cannot vote in this poll.";
  return null;
}

/** A public vote cannot be taken back and anyone can see it, so it is confirmed first (D14, critic 2 item 8). */
export function voteNeedsConfirm(visibility: RepoInfo["visibility"] | null): boolean {
  return visibility === "PUBLIC";
}

export type ConvertAvailability =
  | { kind: "converted"; issue: NonNullable<DiscussionView["conversion"]>["issue"] }
  | { kind: "available" }
  | { kind: "unavailable"; reason: string };

/**
 * The convert-availability rule (DESIGN.md 3.7). A converted discussion shows its issue and never offers a
 * second conversion. Otherwise conversion needs the repository loaded, Discussions and Issues on, and the
 * repository not archived.
 */
export function convertAvailability(
  discussion: Pick<DiscussionView, "conversion">,
  repo: Pick<RepoInfo, "hasDiscussionsEnabled" | "hasIssuesEnabled" | "archived"> | null,
): ConvertAvailability {
  if (discussion.conversion) return { kind: "converted", issue: discussion.conversion.issue };
  if (!repo) return { kind: "unavailable", reason: "Checking the repository…" };
  if (!repo.hasDiscussionsEnabled) return { kind: "unavailable", reason: "Discussions are not enabled on this repository." };
  if (!repo.hasIssuesEnabled) return { kind: "unavailable", reason: "Issues are turned off on this repository." };
  if (repo.archived) return { kind: "unavailable", reason: "This repository is archived." };
  return { kind: "available" };
}

/** Answers are marked only in answerable categories, and only on a comment that is not already the answer. */
export function canMarkAnswer(discussion: Pick<DiscussionView, "category">, comment: Pick<CommentInfo, "id"> & { isAnswer: boolean }): boolean {
  return discussion.category.isAnswerable && !comment.isAnswer;
}

/** Prefill for the convert dialog. The server adds the link again if the person deletes it. */
export function defaultConvertBody(discussion: Pick<DiscussionView, "body" | "url">): string {
  return `${discussion.body}\n\n---\nConverted from discussion ${discussion.url}`;
}

export const CLOSE_REASONS: readonly { value: CloseReason; label: string }[] = [
  { value: "RESOLVED", label: "Resolved" },
  { value: "OUTDATED", label: "Outdated" },
  { value: "DUPLICATE", label: "Duplicate" },
];

export type AnsweredChoice = "any" | "answered" | "unanswered";

export function answeredFilter(choice: AnsweredChoice): boolean | undefined {
  if (choice === "answered") return true;
  if (choice === "unanswered") return false;
  return undefined;
}

/** The server's 409 for a repository with Discussions off (section 5.5). */
export function isDiscussionsDisabled(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && /discussions are not enabled/i.test(err.message);
}

/** Text to show and announce for a failed request. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.body.reauth) return "Sign in with GitHub again to continue.";
    if (err.status === 429) return "GitHub is limiting requests. Try again shortly.";
    return err.message || `Request failed (${err.status})`;
  }
  return err instanceof Error ? err.message : "Something went wrong";
}

/** Live invalidations that should refresh a discussion view. Kinds are "<subject>.<action>". */
export function refreshesDiscussions(kind: string): boolean {
  return kind === "reconnect" || kind.startsWith("discussion.") || kind.startsWith("discussion_comment.");
}
