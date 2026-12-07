// PullGateway: PR list and detail, reviews and threads, merges, and the changelog PR (DESIGN.md 3.1 and 4.1).
import { insertUnreleasedLine } from "./changelog";
import { nullIfNotFound } from "./graphql";
import type { CommentInfo } from "./issues";
import type { Label } from "./repos";
import { GitHubRequestError, type RestFn } from "./rest";
import * as Q from "./pulls-queries";
import { GateFailedError, NotFoundError, type Actor, type CheckItem, type CheckState, type CheckSummary, type GraphQLFn, type Page } from "./types";

/** GitHub caps a pull request at 3,000 changed files for this gateway (DESIGN.md 5.6). */
const MAX_FILES = 3000;
/** Head-commit checks read per detail (100 per page). */
const MAX_CHECKS = 1000;
/** Review threads read per detail (100 per page). */
const MAX_THREADS = 1000;
/** Comments read per review thread (50 with the thread, then 100 per page). */
const MAX_THREAD_COMMENTS = 1000;
/** Open PRs scanned for a same-repository head before findOpen gives up (20 per page). */
const MAX_FIND_OPEN = 500;

export interface PullSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  author: string | null;
  baseRef: string;
  headRef: string;
  headOid: string | null;
  /** schema:27647 */
  isCrossRepository: boolean;
  /** schema:27625 */
  headRepository: string | null;
  reviewDecision: string | null;
  checksState: CheckState | null;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  updatedAt: string;
  labels: Label[];
  milestone: { number: number; title: string } | null;
  assignees: Actor[];
}

export interface ReviewThread {
  id: string;
  path: string;
  line: number | null;
  side: "LEFT" | "RIGHT";
  resolved: boolean;
  outdated: boolean;
  comments: CommentInfo[];
}

export interface PullDetail extends PullSummary {
  body: string;
  reviewRequests: Actor[];
  latestReviews: { author: string | null; state: string; submittedAt: string | null }[];
  threads: ReviewThread[];
  viewerPendingReviewId: string | null;
  files: { path: string; additions: number; deletions: number; changeType: string; viewed: string }[];
  checks: CheckSummary;
  commits: number;
  projectItems: { id: string; projectId: string; projectTitle: string }[];
  /** Added to the Wave 0 contract: the merge methods the repository allows (schema:33847, 34185, 34367). */
  allowedMergeMethods: ("MERGE" | "SQUASH" | "REBASE")[];
  /** PullRequest.viewerDidAuthor, as GitHub answers it for the caller (self-approval is refused). */
  viewerDidAuthor: boolean;
}

/** From REST: PullRequestChangedFile has no patch field (VERIFIED), so the patch comes from the REST files route. */
export interface PullFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string | null;
}

export interface ChangelogPrInput {
  repoId: string;
  owner: string;
  name: string;
  baseRef: string;
  branch: string;
  title: string;
  body: string;
  changelogFile: string;
  line: string;
}

/**
 * The head moved between the caller's read and the merge (expectedHeadOid mismatch). HTTP 409.
 * Added to the Wave 0 contract: shared.ts maps it to 409.
 */
export class HeadMovedError extends Error {
  constructor() {
    super("The pull request changed after it was read. Reload it and try again.");
    this.name = "HeadMovedError";
  }
}

// ---- raw GraphQL shapes (only what the documents select) ----
interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}
interface Conn<T> {
  nodes?: (T | null)[] | null;
  pageInfo?: PageInfo;
}
interface RawLabel {
  id: string;
  name: string;
  color: string;
  description: string | null;
}
interface RawSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  state: PullSummary["state"];
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid: string | null;
  isCrossRepository: boolean;
  reviewDecision: string | null;
  mergeable: PullSummary["mergeable"];
  mergeStateStatus: string;
  updatedAt: string;
  author: { login: string } | null;
  headRepository: { nameWithOwner: string } | null;
  statusCheckRollup: { state: string } | null;
  labels?: Conn<RawLabel> | null;
  milestone: { number: number; title: string } | null;
  assignees?: Conn<{ id: string; login: string }> | null;
}
interface RawFile {
  path: string;
  additions: number;
  deletions: number;
  changeType: string;
  viewerViewedState: string;
}
interface RawContext {
  __typename?: string;
  name?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  checkSuite?: { app: { databaseId: number | null } | null } | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
}
interface RawComment {
  id: string;
  body: string;
  createdAt: string;
  url: string;
  author: { login: string } | null;
}
interface RawThread {
  id: string;
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  diffSide: "LEFT" | "RIGHT";
  comments?: Conn<RawComment> | null;
}
interface RawDetail extends RawSummary {
  body: string;
  viewerDidAuthor: boolean;
  commits: { totalCount: number };
  repository: { mergeCommitAllowed: boolean; squashMergeAllowed: boolean; rebaseMergeAllowed: boolean } | null;
  reviews?: Conn<{ id: string }> | null;
  reviewRequests?: Conn<{ requestedReviewer: { id?: string; login?: string } | null }> | null;
  latestReviews?: Conn<{ state: string; submittedAt: string | null; author: { login: string } | null }> | null;
  reviewThreads?: Conn<RawThread> | null;
  files?: Conn<RawFile> | null;
  statusCheckRollup: { state: string; contexts?: Conn<RawContext> | null } | null;
  projectItems?: Conn<{ id: string; project: { id: string; title: string } }> | null;
}
interface RestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

// ---- mapping helpers ----

function nodesOf<T>(conn: Conn<T> | null | undefined): T[] {
  return (conn?.nodes ?? []).filter((n): n is T => n !== null && n !== undefined);
}

/**
 * Check conclusions (schema:2566-2595; DESIGN.md 4.1, critic 1 A13). SUCCESS, SKIPPED and NEUTRAL pass, as they do for
 * GitHub's required status checks: "Successful check statuses are success, skipped, and neutral" (GitHub Docs,
 * "Troubleshooting required status checks", checked 2026-12-07). No conclusion yet is PENDING. Every other
 * conclusion, and any value GitHub adds later, fails closed.
 */
export function conclusionState(conclusion: string | null | undefined): CheckState {
  if (!conclusion) return "PENDING";
  if (conclusion === "SUCCESS" || conclusion === "SKIPPED" || conclusion === "NEUTRAL") return "SUCCESS";
  return "FAILURE";
}

/** Commit status states (schema StatusState). EXPECTED and PENDING wait; ERROR, FAILURE and unknown values fail. */
export function statusState(state: string): CheckState {
  if (state === "SUCCESS") return "SUCCESS";
  if (state === "PENDING" || state === "EXPECTED") return "PENDING";
  return "FAILURE";
}

function toCheckItem(raw: RawContext): CheckItem | null {
  if (raw.__typename === "CheckRun") {
    return {
      name: raw.name ?? "",
      kind: "CHECK_RUN",
      state: conclusionState(raw.conclusion),
      url: raw.detailsUrl ?? null,
      appId: raw.checkSuite?.app?.databaseId ?? null,
    };
  }
  if (raw.__typename === "StatusContext") {
    return {
      name: raw.context ?? "",
      kind: "STATUS",
      state: statusState(raw.state ?? ""),
      url: raw.targetUrl ?? null,
      appId: null,
    };
  }
  return null;
}

function toSummary(raw: RawSummary): PullSummary {
  return {
    id: raw.id,
    number: raw.number,
    title: raw.title,
    url: raw.url,
    state: raw.state,
    isDraft: raw.isDraft,
    author: raw.author?.login ?? null,
    baseRef: raw.baseRefName,
    headRef: raw.headRefName,
    headOid: raw.headRefOid ?? null,
    isCrossRepository: raw.isCrossRepository,
    headRepository: raw.headRepository?.nameWithOwner ?? null,
    reviewDecision: raw.reviewDecision ?? null,
    checksState: raw.statusCheckRollup ? statusState(raw.statusCheckRollup.state) : null,
    mergeable: raw.mergeable,
    mergeStateStatus: raw.mergeStateStatus,
    updatedAt: raw.updatedAt,
    labels: nodesOf(raw.labels).map((l) => ({ id: l.id, name: l.name, color: l.color, description: l.description ?? null })),
    milestone: raw.milestone ? { number: raw.milestone.number, title: raw.milestone.title } : null,
    assignees: nodesOf(raw.assignees).map((a) => ({ id: a.id, login: a.login })),
  };
}

function toComment(raw: RawComment): CommentInfo {
  return { id: raw.id, author: raw.author?.login ?? null, body: raw.body, createdAt: raw.createdAt, url: raw.url };
}

function toThread(raw: RawThread): ReviewThread {
  return {
    id: raw.id,
    path: raw.path,
    line: raw.line ?? null,
    side: raw.diffSide,
    resolved: raw.isResolved,
    outdated: raw.isOutdated,
    comments: nodesOf(raw.comments).map(toComment),
  };
}

function allowedMethodsOf(repo: RawDetail["repository"]): PullDetail["allowedMergeMethods"] {
  if (!repo) return [];
  const methods: PullDetail["allowedMergeMethods"] = [];
  if (repo.mergeCommitAllowed) methods.push("MERGE");
  if (repo.squashMergeAllowed) methods.push("SQUASH");
  if (repo.rebaseMergeAllowed) methods.push("REBASE");
  return methods;
}

/** Pages a connection: the first page is already in hand, later pages come from `next`. */
async function collect<T>(first: Conn<T> | null | undefined, next: (after: string) => Promise<Conn<T> | null | undefined>, max: number): Promise<T[]> {
  const out = nodesOf(first);
  let page = first;
  while (page?.pageInfo?.hasNextPage && page.pageInfo.endCursor && out.length < max) {
    page = await next(page.pageInfo.endCursor);
    out.push(...nodesOf(page));
  }
  return out.slice(0, max);
}

const HEAD_MOVED_MESSAGE = /head branch was modified|expected head oid|head ref must match/i;

/** Rethrows GitHub's expectedHeadOid mismatch as HeadMovedError (VERIFY: GitHub's message text). */
function headMoved(error: unknown): unknown {
  return error instanceof Error && HEAD_MOVED_MESSAGE.test(error.message) ? new HeadMovedError() : error;
}

/** AddPullRequestReviewInput.commitOID when the caller named the head it saw. */
function commitOf(expectedHeadOid: string | undefined): { commitOID?: string } {
  return expectedHeadOid !== undefined ? { commitOID: expectedHeadOid } : {};
}

function sameRepo(a: string | null, b: string): boolean {
  return a !== null && a.toLowerCase() === b.toLowerCase();
}

export class PullGateway {
  constructor(
    private readonly gql: GraphQLFn,
    private readonly rest?: RestFn,
  ) {}

  async list(
    owner: string,
    name: string,
    filter: { states?: ("OPEN" | "CLOSED" | "MERGED")[]; baseRef?: string; first?: number; after?: string | null },
  ): Promise<Page<PullSummary>> {
    const first = Math.min(Math.max(filter.first ?? 25, 1), 100);
    const data = await this.gql<{ repository: { pullRequests: Conn<RawSummary> } | null }>(Q.LIST_PULLS, {
      owner,
      name,
      states: filter.states ?? null,
      baseRef: filter.baseRef ?? null,
      first,
      after: filter.after ?? null,
    });
    const conn = data.repository?.pullRequests;
    if (!conn) throw new NotFoundError("repository");
    return {
      items: nodesOf(conn).map(toSummary),
      nextCursor: conn.pageInfo?.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null,
    };
  }

  async get(owner: string, name: string, number: number): Promise<PullDetail> {
    const data = await this.gql<{ repository: { pullRequest: RawDetail | null } | null }>(Q.GET_PULL, { owner, name, number });
    const raw = data.repository?.pullRequest;
    if (!raw) throw new NotFoundError("pull request");
    return this.toDetail(raw);
  }

  /** null when the viewer cannot see the node (GitHub's NOT_FOUND included), or when it is not a pull request. */
  async getByNodeId(id: string): Promise<PullDetail | null> {
    const data = await nullIfNotFound(() => this.gql<{ node: RawDetail | null }>(Q.GET_PULL_BY_ID, { id }));
    // A node of another type matches no fragment, so it arrives without an id.
    if (!data?.node?.id) return null;
    return this.toDetail(data.node);
  }

  /** REST, 100 per page, at most 3,000 files. Pages past the cap are empty. */
  async files(owner: string, name: string, number: number, page: number, perPage = 100): Promise<PullFile[]> {
    if (!this.rest) throw new Error("REST is not available on this gateway");
    const size = Math.min(Math.max(perPage, 1), 100);
    const pageNumber = Math.max(page, 1);
    if ((pageNumber - 1) * size >= MAX_FILES) return [];
    const res = await this.rest<RestFile[]>("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", {
      owner,
      repo: name,
      pull_number: number,
      page: pageNumber,
      per_page: size,
    });
    if (res.status < 200 || res.status >= 300) throw new GitHubRequestError(res.status, "GitHub did not return the changed files");
    return res.data.map((f) => ({
      path: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch ?? null,
    }));
  }

  async create(
    repoId: string,
    input: { title: string; body?: string; baseRef: string; headRef: string; draft?: boolean },
  ): Promise<PullSummary> {
    const data = await this.gql<{ createPullRequest: { pullRequest: RawSummary | null } | null }>(Q.CREATE_PULL, {
      input: {
        repositoryId: repoId,
        title: input.title,
        body: input.body ?? "",
        baseRefName: input.baseRef,
        headRefName: input.headRef,
        draft: input.draft ?? false,
      },
    });
    const pr = data.createPullRequest?.pullRequest;
    if (!pr) throw new Error("GitHub did not return the new pull request");
    return toSummary(pr);
  }

  /**
   * The changelog PR flow (DESIGN.md 3.6): read the base head and changelog, insert the line, create
   * refs/heads/<branch>, commit the file with expectedHeadOid, then open the PR.
   * Deviation from the design's order: the file is read and the line inserted before createRef, so a
   * missing changelog or heading cannot leave an orphan branch behind.
   */
  async createChangelogPr(input: ChangelogPrInput): Promise<PullSummary> {
    const { owner, name, baseRef, branch, changelogFile } = input;
    const head = await this.gql<{ repository: { ref: { target: { oid?: string } | null } | null } | null }>(Q.READ_BASE_OID, {
      owner,
      name,
      ref: `refs/heads/${baseRef}`,
    });
    const oid = head.repository?.ref?.target?.oid;
    if (!oid) throw new NotFoundError(`branch ${baseRef}`);

    const file = await this.gql<{
      repository: { object: { file: { object: { text?: string | null; isTruncated?: boolean } | null } | null } | null } | null;
    }>(Q.READ_FILE_AT_OID, { owner, name, oid, path: changelogFile });
    const blob = file.repository?.object?.file?.object;
    const text = blob?.text;
    if (typeof text !== "string") throw new NotFoundError(`${changelogFile} on ${baseRef}`);
    // The whole file is committed back, so a cut-off copy would delete the history past the cut (Blob.isTruncated).
    if (blob?.isTruncated === true) {
      throw new GateFailedError("changelog", `${changelogFile} is too large for GitHub to return whole, so it was not changed. Add the line on GitHub.`);
    }

    let updated: string;
    try {
      updated = insertUnreleasedLine(text, input.line);
    } catch (error) {
      throw new GateFailedError("changelog", error instanceof Error ? error.message : "CHANGELOG line rejected");
    }

    await this.gql(Q.CREATE_REF, { input: { repositoryId: input.repoId, name: `refs/heads/${branch}`, oid } });
    await this.gql(Q.CREATE_COMMIT_ON_BRANCH, {
      input: {
        branch: { repositoryNameWithOwner: `${owner}/${name}`, branchName: branch },
        message: { headline: input.title },
        fileChanges: { additions: [{ path: changelogFile, contents: Buffer.from(updated, "utf8").toString("base64") }] },
        expectedHeadOid: oid,
      },
    });
    return this.create(input.repoId, { title: input.title, body: input.body, baseRef, headRef: branch });
  }

  /**
   * Submits the viewer's pending review when one exists; otherwise the review is posted at once.
   * expectedHeadOid, the head the reviewer saw, is sent as commitOID (AddPullRequestReviewInput, schema:590),
   * so a push after the caller's check cannot attach the review to code the reviewer never saw. A pending
   * review is already tied to the commit it was started on.
   */
  async submitReview(
    pullId: string,
    input: { event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body?: string; expectedHeadOid?: string },
  ): Promise<void> {
    const pending = await this.pendingReview(pullId);
    if (input.event === "APPROVE" && pending.viewerDidAuthor) {
      throw new GateFailedError("self-approval", "You cannot approve your own pull request");
    }
    const body = input.body !== undefined ? { body: input.body } : {};
    if (pending.pendingId) {
      await this.gql(Q.SUBMIT_REVIEW, { input: { pullRequestReviewId: pending.pendingId, event: input.event, ...body } });
      return;
    }
    await this.gql(Q.ADD_REVIEW, { input: { pullRequestId: pullId, event: input.event, ...body, ...commitOf(input.expectedHeadOid) } });
  }

  /**
   * Adds the thread to the viewer's pending review, creating that review when there is none. The input
   * names only pullRequestReviewId, which the schema documents as "the Node ID of the review to modify"
   * (AddPullRequestReviewThreadInput; pullRequestId is optional). A new pending
   * review is started on expectedHeadOid when given, so the line is anchored to the diff the reviewer saw.
   */
  async addThread(
    pullId: string,
    input: { path: string; line: number; side: "LEFT" | "RIGHT"; body: string; expectedHeadOid?: string },
  ): Promise<void> {
    const pending = await this.pendingReview(pullId);
    const reviewId = pending.pendingId ?? (await this.createPendingReview(pullId, input.expectedHeadOid));
    await this.gql(Q.ADD_THREAD, {
      input: { pullRequestReviewId: reviewId, path: input.path, line: input.line, side: input.side, body: input.body },
    });
  }

  /** Replies post at once: pullRequestReviewId, "the pending review to which the reply will belong", is left out (schema). */
  async replyToThread(threadId: string, body: string): Promise<void> {
    await this.gql(Q.REPLY_THREAD, { input: { pullRequestReviewThreadId: threadId, body } });
  }

  async setThreadResolved(threadId: string, resolved: boolean): Promise<void> {
    if (resolved) {
      await this.gql(Q.RESOLVE_THREAD, { input: { threadId } });
    } else {
      await this.gql(Q.UNRESOLVE_THREAD, { input: { threadId } });
    }
  }

  /** union: true (schema:36512), so existing requests stay. */
  async requestReviewers(pullId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) throw new Error("No reviewers were given");
    await this.gql(Q.REQUEST_REVIEWS, { input: { pullRequestId: pullId, userIds, union: true } });
  }

  async setDraft(pullId: string, draft: boolean): Promise<void> {
    if (draft) {
      await this.gql(Q.CONVERT_TO_DRAFT, { input: { pullRequestId: pullId } });
    } else {
      await this.gql(Q.MARK_READY, { input: { pullRequestId: pullId } });
    }
  }

  /**
   * Merges the base into the head. Refused for main and staging by the route (DESIGN.md 5.6). A head that
   * moved after the caller's read raises HeadMovedError, as merge() does.
   */
  async updateBranch(pullId: string, expectedHeadOid: string): Promise<void> {
    try {
      await this.gql(Q.UPDATE_BRANCH, { input: { pullRequestId: pullId, expectedHeadOid } });
    } catch (error) {
      throw headMoved(error);
    }
  }

  /**
   * Labels and milestone (D46). `labelIds` replaces the whole label set; `milestoneId: null` clears the milestone.
   * A key left out is not sent, so GitHub leaves that part alone. Both left out is refused before any call.
   */
  async updateMeta(pullId: string, input: { labelIds?: string[]; milestoneId?: string | null }): Promise<void> {
    const vars: Record<string, unknown> = { pullRequestId: pullId };
    if (input.labelIds !== undefined) vars.labelIds = input.labelIds;
    if (input.milestoneId !== undefined) vars.milestoneId = input.milestoneId;
    if (Object.keys(vars).length === 1) throw new Error("Send labelIds or milestoneId");
    await this.gql(Q.UPDATE_PULL_META, { input: vars });
  }

  async setState(pullId: string, state: "OPEN" | "CLOSED"): Promise<void> {
    if (state === "OPEN") {
      await this.gql(Q.REOPEN_PULL, { input: { pullRequestId: pullId } });
    } else {
      await this.gql(Q.CLOSE_PULL, { input: { pullRequestId: pullId } });
    }
  }

  /**
   * mergePullRequest with expectedHeadOid. A head that moved raises HeadMovedError (VERIFY: GitHub's
   * message text). The gates run in the route, before this call.
   */
  async merge(
    pullId: string,
    input: { method: "MERGE" | "SQUASH" | "REBASE"; expectedHeadOid: string; commitHeadline?: string },
  ): Promise<{ mergedAt: string | null }> {
    let data: { mergePullRequest: { pullRequest: { mergedAt: string | null } | null } | null };
    try {
      data = await this.gql<typeof data>(Q.MERGE_PULL, {
        input: {
          pullRequestId: pullId,
          mergeMethod: input.method,
          expectedHeadOid: input.expectedHeadOid,
          ...(input.commitHeadline !== undefined ? { commitHeadline: input.commitHeadline } : {}),
        },
      });
    } catch (error) {
      throw headMoved(error);
    }
    const pr = data.mergePullRequest?.pullRequest;
    if (!pr) throw new Error("GitHub did not return the merged pull request");
    return { mergedAt: pr.mergedAt ?? null };
  }

  /**
   * The open PR from `headRef` of this repository into `baseRef`, or null. headRefName matches any branch of
   * that name, a fork's included, so PRs whose head is not in owner/name are skipped: anyone can fork a public
   * repository and open a PR from its own `staging`.
   */
  async findOpen(owner: string, name: string, baseRef: string, headRef: string): Promise<PullSummary | null> {
    const repository = `${owner}/${name}`;
    let after: string | null = null;
    let scanned = 0;
    for (;;) {
      const vars: Record<string, unknown> = { owner, name, baseRef, headRef };
      if (after !== null) vars.after = after;
      const data: { repository: { pullRequests: Conn<RawSummary> } | null } = await this.gql(Q.FIND_OPEN_PULL, vars);
      if (!data.repository) throw new NotFoundError("repository");
      const conn = data.repository.pullRequests;
      const nodes = nodesOf(conn);
      const own = nodes.map(toSummary).find((pr) => !pr.isCrossRepository && sameRepo(pr.headRepository, repository));
      if (own) return own;
      scanned += nodes.length;
      const next = conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
      if (!next || next === after || scanned >= MAX_FIND_OPEN) return null;
      after = next;
    }
  }

  async itemsFor(contentId: string): Promise<{ id: string; projectId: string }[]> {
    const data = await this.gql<{ node: { projectItems?: Conn<{ id: string; project: { id: string } }> } | null }>(
      Q.PULL_PROJECT_ITEMS,
      { id: contentId },
    );
    return nodesOf(data.node?.projectItems).map((item) => ({ id: item.id, projectId: item.project.id }));
  }

  // ---- private helpers ----

  private async toDetail(raw: RawDetail): Promise<PullDetail> {
    const files = await collect<RawFile>(
      raw.files,
      async (after) => {
        const data = await this.gql<{ node: { files?: Conn<RawFile> | null } | null }>(Q.PULL_FILES_PAGE, { id: raw.id, after });
        return data.node?.files;
      },
      MAX_FILES,
    );
    const contexts = await collect<RawContext>(
      raw.statusCheckRollup?.contexts,
      async (after) => {
        const data = await this.gql<{ node: { statusCheckRollup: { contexts?: Conn<RawContext> | null } | null } | null }>(
          Q.PULL_CHECKS_PAGE,
          { id: raw.id, after },
        );
        return data.node?.statusCheckRollup?.contexts;
      },
      MAX_CHECKS,
    );
    const rawThreads = await collect<RawThread>(
      raw.reviewThreads,
      async (after) => {
        const data = await this.gql<{ node: { reviewThreads?: Conn<RawThread> | null } | null }>(Q.PULL_THREADS_PAGE, { id: raw.id, after });
        return data.node?.reviewThreads;
      },
      MAX_THREADS,
    );
    const threads: ReviewThread[] = [];
    for (const thread of rawThreads) {
      const comments = await collect<RawComment>(
        thread.comments,
        async (after) => {
          const data = await this.gql<{ node: { comments?: Conn<RawComment> | null } | null }>(Q.THREAD_COMMENTS_PAGE, { id: thread.id, after });
          return data.node?.comments;
        },
        MAX_THREAD_COMMENTS,
      );
      threads.push({ ...toThread(thread), comments: comments.map(toComment) });
    }
    return {
      ...toSummary(raw),
      body: raw.body,
      reviewRequests: nodesOf(raw.reviewRequests)
        .map((r) => r.requestedReviewer)
        .filter((r): r is { id: string; login: string } => Boolean(r?.id && r.login))
        .map((r) => ({ id: r.id, login: r.login })),
      latestReviews: nodesOf(raw.latestReviews).map((r) => ({
        author: r.author?.login ?? null,
        state: r.state,
        submittedAt: r.submittedAt ?? null,
      })),
      threads,
      viewerPendingReviewId: nodesOf(raw.reviews)[0]?.id ?? null,
      files: files.map((f) => ({
        path: f.path,
        additions: f.additions,
        deletions: f.deletions,
        changeType: f.changeType,
        viewed: f.viewerViewedState,
      })),
      checks: {
        headOid: raw.headRefOid ?? null,
        checks: contexts.map(toCheckItem).filter((c): c is CheckItem => c !== null),
      },
      commits: raw.commits.totalCount,
      projectItems: nodesOf(raw.projectItems).map((item) => ({
        id: item.id,
        projectId: item.project.id,
        projectTitle: item.project.title,
      })),
      allowedMergeMethods: allowedMethodsOf(raw.repository),
      viewerDidAuthor: raw.viewerDidAuthor === true,
    };
  }

  private async pendingReview(pullId: string): Promise<{ viewerDidAuthor: boolean; pendingId: string | null }> {
    const data = await this.gql<{ node: { id?: string; viewerDidAuthor?: boolean; reviews?: Conn<{ id: string }> | null } | null }>(
      Q.PENDING_REVIEW,
      { id: pullId },
    );
    if (!data.node?.id) throw new NotFoundError("pull request");
    return { viewerDidAuthor: data.node.viewerDidAuthor === true, pendingId: nodesOf(data.node.reviews)[0]?.id ?? null };
  }

  private async createPendingReview(pullId: string, expectedHeadOid?: string): Promise<string> {
    const data = await this.gql<{ addPullRequestReview: { pullRequestReview: { id: string } | null } | null }>(Q.ADD_REVIEW, {
      input: { pullRequestId: pullId, ...commitOf(expectedHeadOid) },
    });
    const id = data.addPullRequestReview?.pullRequestReview?.id;
    if (!id) throw new Error("GitHub did not return the pending review");
    return id;
  }
}
