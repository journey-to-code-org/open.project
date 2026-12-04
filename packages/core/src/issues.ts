// IssueGateway: issue list, detail, writes, sub-issues and comments (DESIGN.md 3.1, 4.1).
import {
  ADD_COMMENT,
  ADD_SUB_ISSUE,
  CREATE_ISSUE,
  GET_ISSUE,
  GET_ISSUE_BY_ID,
  ISSUE_ASSIGNEES,
  LIST_COMMENTS,
  LIST_ISSUES,
  REMOVE_SUB_ISSUE,
  RECENT_ISSUES_BY,
  REPLACE_ACTORS,
  UPDATE_ISSUE,
} from "./issues-queries";
import { nullIfNotFound, pageAll } from "./graphql";
import type { Label } from "./repos";
import { AssigneeConflictError, NotFoundError, type Actor, type GraphQLFn, type Page } from "./types";

export interface IssueSummary {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
  labels: Label[];
  milestone: { number: number; title: string } | null;
  assignees: Actor[];
  updatedAt: string;
  closedAt: string | null;
}

export interface IssueDetail extends IssueSummary {
  body: string;
  author: string | null;
  parent: { number: number; title: string } | null;
  subIssues: IssueSummary[];
  subIssuesCompleted: number;
  subIssuesTotal: number;
  projectItems: { id: string; projectId: string; projectTitle: string }[];
}

export interface CommentInfo {
  id: string;
  author: string | null;
  body: string;
  createdAt: string;
  url: string | null;
}

/** labels is a list (schema:14782); milestoneNumber is a String (schema:14795). */
export interface IssueFilter {
  states?: ("OPEN" | "CLOSED")[];
  labels?: string[];
  milestoneNumber?: string;
  assignee?: string;
  first?: number;
  after?: string | null;
}

/** Comments read for one issue (comments() pages up to this many). */
export const MAX_ISSUE_COMMENTS = 2500;

// ---- raw GraphQL shapes (only what we read) ----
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
  state: "OPEN" | "CLOSED";
  url: string;
  closedAt: string | null;
  updatedAt: string;
  labels: { nodes: (RawLabel | null)[] } | null;
  milestone: { number: number; title: string } | null;
  assignees: { totalCount: number; nodes: ({ id: string; login: string } | null)[] } | null;
}

interface RawDetail extends RawSummary {
  body: string;
  author: { login: string } | null;
  parent: { number: number; title: string } | null;
  subIssues: { nodes: (RawSummary | null)[] };
  subIssuesSummary: { completed: number; total: number };
  projectItems: { nodes: ({ id: string; project: { id: string; title: string } } | null)[] };
}

interface RawComment {
  id: string;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  url: string | null;
}

/** Drops keys whose value is undefined. Null is kept, because it clears a field in GitHub's input. */
function compact<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * IssueFilters with only the keys the caller set. A null value means "no assignee" or "no milestone"
 * to GitHub, so an unset filter must be absent, not null.
 */
function issueFilterBy(f: IssueFilter): Record<string, unknown> | null {
  const by: Record<string, unknown> = {};
  if (f.labels && f.labels.length > 0) by.labels = f.labels;
  if (f.milestoneNumber !== undefined) by.milestoneNumber = f.milestoneNumber;
  if (f.assignee !== undefined) by.assignee = f.assignee;
  return Object.keys(by).length > 0 ? by : null;
}

function toLabel(r: RawLabel): Label {
  return { id: r.id, name: r.name, color: r.color, description: r.description ?? null };
}

function toSummary(raw: RawSummary): IssueSummary {
  return {
    id: raw.id,
    number: raw.number,
    title: raw.title,
    state: raw.state,
    url: raw.url,
    labels: (raw.labels?.nodes ?? []).filter((l): l is RawLabel => l !== null).map(toLabel),
    milestone: raw.milestone ? { number: raw.milestone.number, title: raw.milestone.title } : null,
    assignees: (raw.assignees?.nodes ?? []).filter((a): a is { id: string; login: string } => a !== null).map((a) => ({ id: a.id, login: a.login })),
    updatedAt: raw.updatedAt,
    closedAt: raw.closedAt ?? null,
  };
}

function toDetail(raw: RawDetail): IssueDetail {
  return {
    ...toSummary(raw),
    body: raw.body ?? "",
    author: raw.author?.login ?? null,
    parent: raw.parent ? { number: raw.parent.number, title: raw.parent.title } : null,
    subIssues: raw.subIssues.nodes.filter((s): s is RawSummary => s !== null).map(toSummary),
    subIssuesCompleted: raw.subIssuesSummary.completed,
    subIssuesTotal: raw.subIssuesSummary.total,
    projectItems: raw.projectItems.nodes
      .filter((p): p is { id: string; project: { id: string; title: string } } => p !== null)
      .map((p) => ({ id: p.id, projectId: p.project.id, projectTitle: p.project.title })),
  };
}

function toComment(raw: RawComment): CommentInfo {
  return { id: raw.id, author: raw.author?.login ?? null, body: raw.body, createdAt: raw.createdAt, url: raw.url ?? null };
}

function sameSet(a: string[], b: string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
}

export class IssueGateway {
  constructor(private readonly gql: GraphQLFn) {}

  async list(owner: string, name: string, filter: IssueFilter): Promise<Page<IssueSummary>> {
    const data = await this.gql<{ repository: { issues: { nodes: (RawSummary | null)[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null }>(
      LIST_ISSUES,
      {
        owner,
        name,
        first: Math.min(filter.first ?? 25, 100),
        after: filter.after ?? null,
        states: filter.states ?? null,
        filterBy: issueFilterBy(filter),
      },
    );
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    const conn = data.repository.issues;
    return {
      items: conn.nodes.filter((n): n is RawSummary => n !== null).map(toSummary),
      nextCursor: conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null,
    };
  }

  async get(owner: string, name: string, number: number): Promise<IssueDetail> {
    const data = await this.gql<{ repository: { issue: RawDetail | null } | null }>(GET_ISSUE, { owner, name, number });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    if (!data.repository.issue) throw new NotFoundError(`Issue #${number} in ${owner}/${name}`);
    return toDetail(data.repository.issue);
  }

  /** null when the viewer cannot see the node (GitHub's NOT_FOUND included), or when the node is not an issue. */
  async getByNodeId(id: string): Promise<IssueDetail | null> {
    const data = await nullIfNotFound(() => this.gql<{ node: RawDetail | null }>(GET_ISSUE_BY_ID, { id }));
    const node = data?.node;
    // A node that is not an issue comes back as an empty object, which has no number.
    if (!node || node.number === undefined) return null;
    return toDetail(node);
  }

  async create(
    repoId: string,
    input: {
      title: string;
      body?: string;
      labelIds?: string[];
      milestoneId?: string | null;
      assigneeIds?: string[];
      parentIssueId?: string;
      /** Boards to add the new issue to, in the same call (CreateIssueInput.projectV2Ids, schema:5776). */
      projectV2Ids?: string[];
    },
  ): Promise<IssueSummary> {
    const data = await this.gql<{ createIssue: { issue: RawSummary } }>(CREATE_ISSUE, {
      input: compact({
        repositoryId: repoId,
        title: input.title,
        body: input.body,
        labelIds: input.labelIds,
        milestoneId: input.milestoneId,
        assigneeIds: input.assigneeIds,
        parentIssueId: input.parentIssueId,
        projectV2Ids: input.projectV2Ids?.length ? input.projectV2Ids : undefined,
      }),
    });
    return toSummary(data.createIssue.issue);
  }

  /**
   * The newest issue that `createdBy` opened in the repository since `since` whose body contains `marker`, or null.
   * Reads the 50 newest such issues (intake resend recovery); the marker is long and random, so a match is the issue.
   */
  async findCreatedWithMarker(owner: string, name: string, createdBy: string, since: string, marker: string): Promise<{ number: number; url: string } | null> {
    const data = await this.gql<{ repository: { issues: { nodes: ({ number: number; url: string; body: string; createdAt: string } | null)[] } } | null }>(
      RECENT_ISSUES_BY,
      { owner, name, createdBy, since, first: 50 },
    );
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    const hit = data.repository.issues.nodes.find((n) => n !== null && Date.parse(n.createdAt) >= Date.parse(since) && n.body.includes(marker));
    return hit ? { number: hit.number, url: hit.url } : null;
  }

  /** labelIds replaces the label set (UpdateIssueInput, schema:43488). milestoneId null clears the milestone. */
  async update(
    issueId: string,
    input: { title?: string; body?: string; state?: "OPEN" | "CLOSED"; labelIds?: string[]; milestoneId?: string | null },
  ): Promise<void> {
    await this.gql(UPDATE_ISSUE, {
      input: compact({
        id: issueId,
        title: input.title,
        body: input.body,
        state: input.state,
        labelIds: input.labelIds,
        milestoneId: input.milestoneId,
      }),
    });
  }

  /**
   * Replaces the assignee set, but only when GitHub's current set equals `expectedAssigneeIds`.
   * The read and the replacement are two calls, so a change between them is not caught (VERIFY).
   */
  async setAssignees(issueId: string, assigneeIds: string[], expectedAssigneeIds: string[]): Promise<void> {
    const data = await this.gql<{ node: { assignees?: { totalCount: number; nodes: ({ id: string } | null)[] } } | null }>(ISSUE_ASSIGNEES, {
      id: issueId,
    });
    if (!data.node?.assignees) throw new NotFoundError(`Issue ${issueId}`);
    const current = data.node.assignees.nodes.filter((n): n is { id: string } => n !== null).map((n) => n.id);
    if (data.node.assignees.totalCount > current.length) {
      throw new Error("The current assignee list is longer than one page, so it cannot be checked against the expected list");
    }
    if (!sameSet(current, expectedAssigneeIds)) {
      throw new AssigneeConflictError("The assignees changed since you loaded them. Reload and try again.");
    }
    await this.gql(REPLACE_ACTORS, { assignableId: issueId, actorIds: assigneeIds });
  }

  /**
   * Every comment on the issue, oldest first, read `first` at a time (capped at 100 per page) up to
   * MAX_ISSUE_COMMENTS. GitHub orders the connection oldest first, so one page alone would never reach the
   * newest comments of a long issue.
   */
  async comments(issueId: string, first = 50): Promise<CommentInfo[]> {
    const size = Math.min(Math.max(first, 1), 100);
    const raw = await pageAll<RawComment | null>(async (after) => {
      const data = await this.gql<{
        node: { comments?: { nodes: (RawComment | null)[]; pageInfo?: { hasNextPage: boolean; endCursor: string | null } } } | null;
      }>(LIST_COMMENTS, after === null ? { id: issueId, first: size } : { id: issueId, first: size, after });
      if (!data.node?.comments) throw new NotFoundError(`Issue ${issueId}`);
      return { nodes: data.node.comments.nodes, pageInfo: data.node.comments.pageInfo ?? { hasNextPage: false, endCursor: null } };
    }, MAX_ISSUE_COMMENTS);
    return raw.filter((c): c is RawComment => c !== null).map(toComment);
  }

  /** `subjectId` is an issue or pull request node id. */
  async addComment(subjectId: string, body: string): Promise<CommentInfo> {
    const data = await this.gql<{ addComment: { commentEdge: { node: RawComment | null } | null } }>(ADD_COMMENT, { subjectId, body });
    const node = data.addComment.commentEdge?.node;
    if (!node) throw new Error("GitHub did not return the new comment");
    return toComment(node);
  }

  /** `replaceParent` moves a sub-issue that already has a parent (GitHub default: false). */
  async addSubIssue(parentId: string, subIssueId: string, replaceParent?: boolean): Promise<void> {
    await this.gql(ADD_SUB_ISSUE, { issueId: parentId, subIssueId, replaceParent: replaceParent ?? false });
  }

  async removeSubIssue(parentId: string, subIssueId: string): Promise<void> {
    await this.gql(REMOVE_SUB_ISSUE, { issueId: parentId, subIssueId });
  }
}
