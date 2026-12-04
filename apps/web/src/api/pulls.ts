import type {
  Actor,
  CheckSummary,
  GateInput,
  PullDetail,
  PullFile,
  PullSummary,
  ReleaseStatus,
  RepoGateConfig,
  RepoInfo,
} from "@open-project/core";
import { path, request } from "./client";

// Pull requests, reviews, merges and the release view (WP-WEB-PULLS; routes in DESIGN.md 5.6).
// Every call acts as the signed-in person. Writes on a public repository send visibilityConfirm "PUBLIC"
// after the page has shown VisibilityWarning; the server checks it again.

export type PullStateFilter = "open" | "closed" | "merged" | "all";
export type MergeMethod = "MERGE" | "SQUASH" | "REBASE";
export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
type Visibility = RepoInfo["visibility"];
type Confirm = { visibilityConfirm?: "PUBLIC" };

/** One page of the queue, with the repository's REPO_GATES entry (null when it has none). */
export interface PullListResponse {
  items: PullSummary[];
  nextCursor: string | null;
  config: RepoGateConfig | null;
}

/** PullDetail with whether the viewer wrote it, the viewer's login and the repository visibility. */
export type PullView = PullDetail & { viewerDidAuthor: boolean; viewerLogin: string | null; visibility: Visibility };

/** GateInput without the merge method and the typed version, which the merge dialog supplies. */
export type PullGateFacts = Omit<GateInput, "method" | "confirm">;

export type ReleaseView = ReleaseStatus & { visibility: Visibility };

const REPO = "/api/repos/:owner/:repo";
const PULL = "/api/repos/:owner/:repo/pulls/:number";
const THREAD = "/api/repos/:owner/:repo/pulls/:number/threads/:threadId";

function withQuery(base: string, query: Record<string, string | number | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== "") params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function listPulls(
  owner: string,
  repo: string,
  filter: { state?: PullStateFilter; base?: string; cursor?: string | null } = {},
): Promise<PullListResponse> {
  return request("GET", withQuery(path(`${REPO}/pulls`, { owner, repo }), { state: filter.state, base: filter.base, cursor: filter.cursor }));
}

export function getPull(owner: string, repo: string, number: number): Promise<PullView> {
  return request("GET", path(PULL, { owner, repo, number }));
}

/** The facts for evaluateGates. `facts` is null when the repository has no REPO_GATES entry. */
export function pullGates(owner: string, repo: string, number: number): Promise<{ facts: PullGateFacts | null }> {
  return request("GET", path(`${PULL}/gates`, { owner, repo, number }));
}

/** One page (100 files) of changed files with their patch. */
export function pullFiles(owner: string, repo: string, number: number, page: number): Promise<PullFile[]> {
  return request("GET", withQuery(path(`${PULL}/files`, { owner, repo, number }), { page }));
}

export function createPull(
  owner: string,
  repo: string,
  input: { title: string; body?: string; baseRef: string; headRef: string; draft?: boolean } & Confirm,
): Promise<PullSummary> {
  return request("POST", path(`${REPO}/pulls`, { owner, repo }), input);
}

export function createChangelogPr(
  owner: string,
  repo: string,
  input: { line: string; branch: string; title: string; body?: string } & Confirm,
): Promise<PullSummary> {
  return request("POST", path(`${REPO}/changelog-prs`, { owner, repo }), input);
}

export function submitReview(
  owner: string,
  repo: string,
  number: number,
  input: { event: ReviewEvent; body?: string; expectedHeadOid?: string } & Confirm,
): Promise<void> {
  return request("POST", path(`${PULL}/reviews`, { owner, repo, number }), input);
}

export function addThread(
  owner: string,
  repo: string,
  number: number,
  input: { path: string; line: number; side: "LEFT" | "RIGHT"; body: string; expectedHeadOid?: string } & Confirm,
): Promise<void> {
  return request("POST", path(`${PULL}/threads`, { owner, repo, number }), input);
}

export function replyThread(owner: string, repo: string, number: number, threadId: string, body: string, visibilityConfirm?: "PUBLIC"): Promise<void> {
  return request("POST", path(`${THREAD}/replies`, { owner, repo, number, threadId }), { body, visibilityConfirm });
}

export function setThreadResolved(owner: string, repo: string, number: number, threadId: string, resolved: boolean): Promise<void> {
  return request("PUT", path(`${THREAD}/resolved`, { owner, repo, number, threadId }), { resolved });
}

export function requestReviewers(owner: string, repo: string, number: number, userIds: string[]): Promise<void> {
  return request("POST", path(`${PULL}/review-requests`, { owner, repo, number }), { userIds });
}

/** People who can be asked to review: the repository's assignable users, searched by GitHub. */
export function reviewerSuggestions(owner: string, repo: string, query: string): Promise<{ users: Actor[] }> {
  return request("GET", withQuery(path(`${REPO}/reviewer-suggestions`, { owner, repo }), { q: query }));
}

export function setDraft(owner: string, repo: string, number: number, draft: boolean): Promise<void> {
  return request("PUT", path(`${PULL}/draft`, { owner, repo, number }), { draft });
}

export function updateBranch(owner: string, repo: string, number: number, expectedHeadOid: string): Promise<void> {
  return request("POST", path(`${PULL}/update-branch`, { owner, repo, number }), { expectedHeadOid });
}

/** Labels and milestone (D46). labelIds replaces the set; milestoneId null clears it. */
export function updatePullMeta(
  owner: string,
  repo: string,
  number: number,
  input: { labelIds?: string[]; milestoneId?: string | null } & Confirm,
): Promise<void> {
  return request("PATCH", path(PULL, { owner, repo, number }), input);
}

export function setPullState(owner: string, repo: string, number: number, state: "OPEN" | "CLOSED"): Promise<void> {
  return request("PUT", path(`${PULL}/state`, { owner, repo, number }), { state });
}

export function mergePull(
  owner: string,
  repo: string,
  number: number,
  input: { method: MergeMethod; expectedHeadOid: string; confirm?: string } & Confirm,
): Promise<{ merged: true; mergedAt: string | null }> {
  return request("POST", path(`${PULL}/merge`, { owner, repo, number }), input);
}

/** Checks at a branch head. Without a ref the server reads the staging branch (or the default branch). */
export function checks(owner: string, repo: string, ref?: string): Promise<CheckSummary> {
  return request("GET", withQuery(path(`${REPO}/checks`, { owner, repo }), { ref }));
}

export function releaseStatus(owner: string, repo: string): Promise<ReleaseView> {
  return request("GET", path(`${REPO}/release`, { owner, repo }));
}

/** Opens staging into main. `confirm` is the staging version as the person typed it. */
export function openReleasePr(owner: string, repo: string, input: { confirm: string } & Confirm): Promise<PullSummary> {
  return request("POST", path(`${REPO}/release-pr`, { owner, repo }), input);
}
