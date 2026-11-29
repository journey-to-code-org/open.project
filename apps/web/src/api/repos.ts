import type { Actor, CommentInfo, IssueDetail, IssueSummary, Label, MilestoneInfo, Page, RepoInfo } from "@open-project/core";
import { path, request } from "./client";

// WP-WEB-REPO: repositories, labels, milestones and issues (DESIGN.md 5.2 and 5.3).
// Every call acts as the signed-in person; the server re-reads GitHub for each one.
// Public writes take visibilityConfirm: send visibilityConfirmFor(repo.visibility) from VisibilityWarning.

/** A repository with the server's write policy from REPO_GATES (section 5.4). */
export type RepoWithPolicy = RepoInfo & {
  /** Write areas the release configuration turns off (D24, D40). The UI hides those controls. */
  denyWrites: ("labels" | "milestones" | "branches" | "settings")[];
  /** True when the repository has a REPO_GATES entry, so the release tab applies. */
  releaseConfigured: boolean;
};

type Confirm = { visibilityConfirm?: "PUBLIC" };

const repoPath = (template: string, owner: string, repo: string, extra: Record<string, string | number> = {}) =>
  path(template, { owner, repo, ...extra });

function query(params: Record<string, string | number | undefined | null>): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") q.set(key, String(value));
  }
  const text = q.toString();
  return text ? `?${text}` : "";
}

/** Drops undefined keys so a PATCH sends only what changed. */
function defined<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function getRepo(owner: string, repo: string): Promise<RepoWithPolicy> {
  return request("GET", repoPath("/api/repos/:owner/:repo", owner, repo));
}

/** The first 100 repositories of an owner (the route's maximum page). */
export async function listRepos(owner: string): Promise<{ repos: RepoInfo[] }> {
  const repos = await request<RepoInfo[]>("GET", `${path("/api/owners/:owner/repos", { owner })}?first=100`);
  return { repos };
}

export async function labels(owner: string, repo: string): Promise<{ labels: Label[] }> {
  return { labels: await request<Label[]>("GET", `${repoPath("/api/repos/:owner/:repo/labels", owner, repo)}?first=100`) };
}

export function createLabel(
  owner: string,
  repo: string,
  input: { name: string; color: string; description?: string } & Confirm,
): Promise<Label> {
  return request("POST", repoPath("/api/repos/:owner/:repo/labels", owner, repo), defined(input));
}

export function updateLabel(
  owner: string,
  repo: string,
  labelId: string,
  input: { name?: string; color?: string; description?: string } & Confirm,
): Promise<void> {
  return request("PATCH", repoPath("/api/repos/:owner/:repo/labels/:labelId", owner, repo, { labelId }), defined(input));
}

export function deleteLabel(owner: string, repo: string, labelId: string): Promise<void> {
  return request("DELETE", repoPath("/api/repos/:owner/:repo/labels/:labelId", owner, repo, { labelId }));
}

export async function milestones(owner: string, repo: string, state: "OPEN" | "CLOSED" | "ALL"): Promise<{ milestones: MilestoneInfo[] }> {
  const list = await request<MilestoneInfo[]>(
    "GET",
    `${repoPath("/api/repos/:owner/:repo/milestones", owner, repo)}${query({ state: state.toLowerCase() })}`,
  );
  return { milestones: list };
}

/** dueOn is YYYY-MM-DD; the server sends it to GitHub as midnight UTC. */
export function createMilestone(
  owner: string,
  repo: string,
  input: { title: string; description?: string; dueOn?: string } & Confirm,
): Promise<MilestoneInfo> {
  return request("POST", repoPath("/api/repos/:owner/:repo/milestones", owner, repo), defined(input));
}

/** dueOn null clears the date (VERIFY against GitHub). */
export function updateMilestone(
  owner: string,
  repo: string,
  number: number,
  input: { title?: string; description?: string; dueOn?: string | null; state?: "open" | "closed" } & Confirm,
): Promise<void> {
  return request("PATCH", repoPath("/api/repos/:owner/:repo/milestones/:number", owner, repo, { number }), defined(input));
}

export function deleteMilestone(owner: string, repo: string, number: number): Promise<void> {
  return request("DELETE", repoPath("/api/repos/:owner/:repo/milestones/:number", owner, repo, { number }));
}

/**
 * One page of issues. The server filters by one label, so only the first entry of `labels` is sent.
 * Both states (or none given as an explicit empty list) mean all issues; no states means open issues.
 */
export function listIssues(
  owner: string,
  repo: string,
  filter: { states?: ("OPEN" | "CLOSED")[]; labels?: string[]; milestoneNumber?: string; assignee?: string; cursor?: string },
): Promise<Page<IssueSummary>> {
  const states = filter.states;
  const state =
    states === undefined ? undefined : states.length === 1 ? (states[0] === "CLOSED" ? "closed" : "open") : "all";
  return request(
    "GET",
    `${repoPath("/api/repos/:owner/:repo/issues", owner, repo)}${query({
      state,
      label: filter.labels?.[0],
      milestone: filter.milestoneNumber,
      assignee: filter.assignee,
      cursor: filter.cursor,
    })}`,
  );
}

export function getIssue(owner: string, repo: string, number: number): Promise<IssueDetail> {
  return request("GET", repoPath("/api/repos/:owner/:repo/issues/:number", owner, repo, { number }));
}

/** parentIssueNumber makes the new issue a sub-issue of that issue in the same repository. */
export function createIssue(
  owner: string,
  repo: string,
  input: {
    title: string;
    body?: string;
    labelIds?: string[];
    milestoneId?: string | null;
    assigneeIds?: string[];
    parentIssueNumber?: number;
  } & Confirm,
): Promise<IssueSummary> {
  return request("POST", repoPath("/api/repos/:owner/:repo/issues", owner, repo), defined(input));
}

/** labelIds replaces the label set; milestoneId null clears the milestone. */
export function updateIssue(
  owner: string,
  repo: string,
  number: number,
  input: { title?: string; body?: string; state?: "OPEN" | "CLOSED"; labelIds?: string[]; milestoneId?: string | null } & Confirm,
): Promise<void> {
  return request("PATCH", repoPath("/api/repos/:owner/:repo/issues/:number", owner, repo, { number }), defined(input));
}

/** Replaces the assignees. 409 when GitHub's list no longer equals expectedAssigneeIds. */
export function setIssueAssignees(
  owner: string,
  repo: string,
  number: number,
  assigneeIds: string[],
  expectedAssigneeIds: string[],
  visibilityConfirm?: "PUBLIC",
): Promise<void> {
  return request(
    "PUT",
    repoPath("/api/repos/:owner/:repo/issues/:number/assignees", owner, repo, { number }),
    defined({ assigneeIds, expectedAssigneeIds, visibilityConfirm }),
  );
}

export async function issueComments(owner: string, repo: string, number: number): Promise<{ comments: CommentInfo[] }> {
  const comments = await request<CommentInfo[]>(
    "GET",
    `${repoPath("/api/repos/:owner/:repo/issues/:number/comments", owner, repo, { number })}?first=100`,
  );
  return { comments };
}

export function addIssueComment(owner: string, repo: string, number: number, body: string, visibilityConfirm?: "PUBLIC"): Promise<CommentInfo> {
  return request(
    "POST",
    repoPath("/api/repos/:owner/:repo/issues/:number/comments", owner, repo, { number }),
    defined({ body, visibilityConfirm }),
  );
}

export function addSubIssue(
  owner: string,
  repo: string,
  number: number,
  subIssueId: string,
  options: { replaceParent?: boolean; visibilityConfirm?: "PUBLIC" } = {},
): Promise<void> {
  return request(
    "POST",
    repoPath("/api/repos/:owner/:repo/issues/:number/sub-issues", owner, repo, { number }),
    defined({ subIssueId, replaceParent: options.replaceParent, visibilityConfirm: options.visibilityConfirm }),
  );
}

export function removeSubIssue(owner: string, repo: string, number: number, subIssueId: string): Promise<void> {
  return request("DELETE", repoPath("/api/repos/:owner/:repo/issues/:number/sub-issues/:subIssueId", owner, repo, { number, subIssueId }));
}

/** Suggestions for the assignee picker: the repository's assignable users matching the query (D17). */
export function repoAssignees(owner: string, repo: string, q: string): Promise<{ members: Actor[] }> {
  return request("GET", `${repoPath("/api/repos/:owner/:repo/assignees", owner, repo)}${query({ q: q.slice(0, 100) })}`);
}
