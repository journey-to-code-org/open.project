import type { Category, CommentInfo, DiscussionDetail, DiscussionSummary, IssueSummary, Page } from "@open-project/core";
import { path, request } from "./client";

// WP-WEB-DISCUSSIONS. Routes are DESIGN.md 5.7. Every write acts as the signed-in person; public writes send
// visibilityConfirm "PUBLIC" (section 5.0), which the server checks against GitHub's visibility.

export type DiscussionStateFilter = "open" | "closed" | "all";

export interface DiscussionListFilter {
  categoryId?: string;
  answered?: boolean;
  state?: DiscussionStateFilter;
  cursor?: string;
}

/** The issue a converted discussion points to. `issue` is null when the viewer cannot read it. */
export interface DiscussionConversion {
  issue: { id: string; number: number; title: string; url: string; state: "OPEN" | "CLOSED" } | null;
}

export type DiscussionView = DiscussionDetail & { conversion: DiscussionConversion | null };

export type CloseReason = "RESOLVED" | "OUTDATED" | "DUPLICATE";

type Confirm = { visibilityConfirm?: "PUBLIC" };

const base = (owner: string, repo: string) => path("/api/repos/:owner/:repo", { owner, repo });
const one = (owner: string, repo: string, number: number) => path("/api/repos/:owner/:repo/discussions/:number", { owner, repo, number });

export function categories(owner: string, repo: string): Promise<{ categories: Category[] }> {
  return request("GET", `${base(owner, repo)}/discussion-categories`);
}

/** The query string for the list route. Only set filters are sent; open is the server default. */
export function discussionListQuery(filter: DiscussionListFilter): string {
  const q = new URLSearchParams();
  if (filter.categoryId) q.set("categoryId", filter.categoryId);
  if (filter.answered !== undefined) q.set("answered", String(filter.answered));
  if (filter.state && filter.state !== "open") q.set("state", filter.state);
  if (filter.cursor) q.set("cursor", filter.cursor);
  const text = q.toString();
  return text ? `?${text}` : "";
}

export function listDiscussions(owner: string, repo: string, filter: DiscussionListFilter = {}): Promise<Page<DiscussionSummary>> {
  return request("GET", `${base(owner, repo)}/discussions${discussionListQuery(filter)}`);
}

export function getDiscussion(owner: string, repo: string, number: number): Promise<DiscussionView> {
  return request("GET", one(owner, repo, number));
}

export function createDiscussion(
  owner: string,
  repo: string,
  input: { categoryId: string; title: string; body: string } & Confirm,
): Promise<DiscussionSummary> {
  return request("POST", `${base(owner, repo)}/discussions`, input);
}

export function commentDiscussion(
  owner: string,
  repo: string,
  number: number,
  input: { body: string; replyToId?: string } & Confirm,
): Promise<CommentInfo> {
  return request("POST", `${one(owner, repo, number)}/comments`, input);
}

/** There is no un-vote route, so the page confirms first on a public repository (D14). */
export function voteDiscussionPoll(owner: string, repo: string, number: number, input: { pollOptionId: string } & Confirm): Promise<void> {
  return request("POST", `${one(owner, repo, number)}/poll-votes`, input);
}

export function markAnswer(owner: string, repo: string, number: number, commentId: string): Promise<void> {
  return request("POST", `${one(owner, repo, number)}/answer`, { commentId });
}

export function setDiscussionState(
  owner: string,
  repo: string,
  number: number,
  input: { state: "OPEN" | "CLOSED"; reason?: CloseReason },
): Promise<void> {
  return request("PUT", `${one(owner, repo, number)}/state`, input);
}

export interface ConvertInput extends Confirm {
  title?: string;
  body?: string;
  labelIds?: string[];
  /** Boards to add the new issue to, as the signed-in person. */
  projectIds?: string[];
  /** D13: the discussion stays open unless this is true. */
  closeDiscussion?: boolean;
}

/** Creates the issue, comments on the discussion with its link, and stores the pair (section 3.7). */
export function convertDiscussion(
  owner: string,
  repo: string,
  number: number,
  input: ConvertInput,
): Promise<{ issue: IssueSummary; linked: true; existing?: true }> {
  return request("POST", `${one(owner, repo, number)}/convert`, input);
}

/** The next page of a discussion's top-level comments (50, each with its first 20 replies), after `cursor`. */
export function moreDiscussionComments(discussionId: string, cursor: string): Promise<{ comments: DiscussionView["comments"]; nextCursor: string | null }> {
  return request("GET", `${path("/api/discussions/:id/comments", { id: discussionId })}?${new URLSearchParams({ cursor }).toString()}`);
}
