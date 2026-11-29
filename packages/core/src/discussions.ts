// DiscussionGateway: categories, list, detail, comments, polls and answers (DESIGN.md 3.1, 4.1, D13, D14, D23).
// answered is Discussion.isAnswered (schema:8395), commentCount is comments.totalCount, hasPoll is poll != null (schema:8427).
import {
  ADD_DISCUSSION_COMMENT,
  ADD_POLL_VOTE,
  CLOSE_DISCUSSION,
  CREATE_DISCUSSION,
  DISCUSSION_CATEGORIES,
  DISCUSSION_COMMENTS,
  DISCUSSIONS_ENABLED,
  DISCUSSIONS_ENABLED_FOR_NODE,
  GET_DISCUSSION,
  GET_DISCUSSION_BY_ID,
  LIST_DISCUSSIONS,
  MARK_ANSWER,
  REOPEN_DISCUSSION,
} from "./discussions-queries";
import { nullIfNotFound } from "./graphql";
import type { CommentInfo } from "./issues";
import { DiscussionsDisabledError, NotFoundError, type GraphQLFn, type Page } from "./types";

export interface Category {
  id: string;
  name: string;
  emoji: string;
  isAnswerable: boolean;
}

export interface DiscussionSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  answered: boolean;
  category: Category;
  author: string | null;
  updatedAt: string;
  commentCount: number;
  hasPoll: boolean;
}

export interface PollInfo {
  id: string;
  question: string;
  totalVotes: number;
  viewerHasVoted: boolean;
  viewerCanVote: boolean;
  /** viewerHasVoted is DiscussionPollOption.viewerHasVoted (schema:8900): the caller chose this option. */
  options: { id: string; text: string; votes: number; viewerHasVoted: boolean }[];
}

/** A top-level discussion comment with its first 20 replies. replyCount is the full count, so a UI can say more exist. */
export interface DiscussionComment extends CommentInfo {
  isAnswer: boolean;
  replies: CommentInfo[];
  replyCount: number;
}

export interface DiscussionDetail extends DiscussionSummary {
  body: string;
  poll: PollInfo | null;
  /** The first 50 top-level comments. The rest come from DiscussionGateway.comments with commentsNextCursor. */
  comments: DiscussionComment[];
  commentsNextCursor: string | null;
}

// ---- raw GraphQL shapes (only what we read) ----
interface RawCategory {
  id: string;
  name: string;
  emoji: string;
  isAnswerable: boolean;
}

interface RawSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
  isAnswered: boolean | null;
  updatedAt: string;
  author: { login: string } | null;
  category: RawCategory;
  comments: { totalCount: number };
  poll: { id: string } | null;
}

interface RawPoll {
  id: string;
  question: string;
  totalVoteCount: number;
  viewerHasVoted: boolean;
  viewerCanVote: boolean;
  options: { nodes: ({ id: string; option: string; totalVoteCount: number; viewerHasVoted?: boolean } | null)[] | null } | null;
}

interface RawComment {
  id: string;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  url: string | null;
}

interface RawThreadComment extends RawComment {
  isAnswer: boolean;
  replies?: { totalCount: number; nodes: (RawComment | null)[] | null } | null;
}

interface RawCommentConnection {
  pageInfo?: PageInfo;
  nodes: (RawThreadComment | null)[];
}

interface RawDetail extends Omit<RawSummary, "poll"> {
  body: string;
  poll: RawPoll | null;
  discussionComments: RawCommentConnection;
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

/** Drops keys whose value is undefined. Null is kept, because it clears a field in GitHub's input. */
function compact<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function toCategory(r: RawCategory): Category {
  return { id: r.id, name: r.name, emoji: r.emoji, isAnswerable: r.isAnswerable };
}

function toSummary(raw: RawSummary): DiscussionSummary {
  return {
    id: raw.id,
    number: raw.number,
    title: raw.title,
    url: raw.url,
    state: raw.closed ? "CLOSED" : "OPEN",
    answered: raw.isAnswered === true,
    category: toCategory(raw.category),
    author: raw.author?.login ?? null,
    updatedAt: raw.updatedAt,
    commentCount: raw.comments.totalCount,
    hasPoll: raw.poll !== null,
  };
}

function toPoll(raw: RawPoll): PollInfo {
  return {
    id: raw.id,
    question: raw.question,
    totalVotes: raw.totalVoteCount,
    viewerHasVoted: raw.viewerHasVoted,
    viewerCanVote: raw.viewerCanVote,
    options: (raw.options?.nodes ?? [])
      .filter((o): o is NonNullable<typeof o> => o !== null)
      .map((o) => ({ id: o.id, text: o.option, votes: o.totalVoteCount, viewerHasVoted: o.viewerHasVoted === true })),
  };
}

function toComment(raw: RawComment): CommentInfo {
  return { id: raw.id, author: raw.author?.login ?? null, body: raw.body, createdAt: raw.createdAt, url: raw.url ?? null };
}

function toThreadComment(raw: RawThreadComment): DiscussionComment {
  const replies = (raw.replies?.nodes ?? []).filter((r): r is RawComment => r !== null).map(toComment);
  return { ...toComment(raw), isAnswer: raw.isAnswer, replies, replyCount: raw.replies?.totalCount ?? replies.length };
}

function commentPage(conn: RawCommentConnection): Page<DiscussionComment> {
  return {
    items: conn.nodes.filter((c): c is RawThreadComment => c !== null).map(toThreadComment),
    nextCursor: conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null,
  };
}

function toDetail(raw: RawDetail): DiscussionDetail {
  const page = commentPage(raw.discussionComments);
  return {
    ...toSummary(raw),
    body: raw.body,
    poll: raw.poll ? toPoll(raw.poll) : null,
    comments: page.items,
    commentsNextCursor: page.nextCursor,
  };
}

/** Throws DiscussionsDisabledError when the repository has Discussions off. */
function requireEnabled(enabled: boolean): void {
  if (!enabled) throw new DiscussionsDisabledError("Discussions are not enabled on this repository");
}

export class DiscussionGateway {
  constructor(private readonly gql: GraphQLFn) {}

  /** Throws NotFoundError for a repository the viewer cannot read. */
  async enabled(owner: string, name: string): Promise<boolean> {
    const data = await this.gql<{ repository: { hasDiscussionsEnabled: boolean } | null }>(DISCUSSIONS_ENABLED, { owner, name });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    return data.repository.hasDiscussionsEnabled;
  }

  /** Enabled check for id-based writes: resolves the repository a node belongs to. */
  private async requireEnabledForNode(id: string): Promise<void> {
    const data = await this.gql<{
      node: {
        hasDiscussionsEnabled?: boolean;
        discussion?: { repository: { hasDiscussionsEnabled: boolean } };
        repository?: { hasDiscussionsEnabled: boolean };
        poll?: { discussion: { repository: { hasDiscussionsEnabled: boolean } } };
      } | null;
    }>(DISCUSSIONS_ENABLED_FOR_NODE, { id });
    const node = data.node;
    if (!node) throw new NotFoundError(`Node ${id}`);
    const flag =
      node.hasDiscussionsEnabled ??
      node.repository?.hasDiscussionsEnabled ??
      node.discussion?.repository.hasDiscussionsEnabled ??
      node.poll?.discussion.repository.hasDiscussionsEnabled;
    if (flag === undefined) throw new NotFoundError(`Discussion-related node ${id}`);
    requireEnabled(flag);
  }

  async categories(owner: string, name: string): Promise<Category[]> {
    requireEnabled(await this.enabled(owner, name));
    const data = await this.gql<{ repository: { discussionCategories: { nodes: (RawCategory | null)[] } } | null }>(DISCUSSION_CATEGORIES, {
      owner,
      name,
    });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    return data.repository.discussionCategories.nodes.filter((c): c is RawCategory => c !== null).map(toCategory);
  }

  async list(
    owner: string,
    name: string,
    filter: { categoryId?: string; answered?: boolean; states?: ("OPEN" | "CLOSED")[]; first?: number; after?: string | null },
  ): Promise<Page<DiscussionSummary>> {
    requireEnabled(await this.enabled(owner, name));
    const data = await this.gql<{ repository: { discussions: { nodes: (RawSummary | null)[]; pageInfo: PageInfo } } | null }>(LIST_DISCUSSIONS, {
      owner,
      name,
      first: Math.min(filter.first ?? 25, 100),
      after: filter.after ?? null,
      categoryId: filter.categoryId ?? null,
      answered: filter.answered ?? null,
      states: filter.states ?? null,
    });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    const conn = data.repository.discussions;
    return {
      items: conn.nodes.filter((n): n is RawSummary => n !== null).map(toSummary),
      nextCursor: conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null,
    };
  }

  async get(owner: string, name: string, number: number): Promise<DiscussionDetail> {
    requireEnabled(await this.enabled(owner, name));
    const data = await this.gql<{ repository: { discussion: RawDetail | null } | null }>(GET_DISCUSSION, { owner, name, number });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    if (!data.repository.discussion) throw new NotFoundError(`Discussion #${number} in ${owner}/${name}`);
    return toDetail(data.repository.discussion);
  }

  /**
   * A discussion by node id, with the repository it is in. Null when the caller cannot see it or the node is
   * not a discussion. No enabled check runs: a discussion that resolves is in a repository with Discussions on.
   */
  async getByNodeId(id: string): Promise<(DiscussionDetail & { repository: string }) | null> {
    const data = await nullIfNotFound(() =>
      this.gql<{ node: (RawDetail & { repository?: { nameWithOwner: string } }) | null }>(GET_DISCUSSION_BY_ID, { id }),
    );
    const node = data?.node;
    if (!node || node.number === undefined || !node.repository) return null;
    return { ...toDetail(node), repository: node.repository.nameWithOwner };
  }

  /**
   * One page of top-level comments, each with its first replies. Pass the detail's commentsNextCursor as
   * `after` to read past the first 50. `first` is capped at 100.
   */
  async comments(discussionId: string, opts: { first?: number; after?: string | null } = {}): Promise<Page<DiscussionComment>> {
    const data = await this.gql<{ node: { comments?: RawCommentConnection } | null }>(DISCUSSION_COMMENTS, {
      id: discussionId,
      first: Math.min(Math.max(opts.first ?? 50, 1), 100),
      after: opts.after ?? null,
    });
    if (!data.node?.comments) throw new NotFoundError(`Discussion ${discussionId}`);
    return commentPage(data.node.comments);
  }

  /** `repoId` is the repository node id. */
  async create(repoId: string, input: { categoryId: string; title: string; body: string }): Promise<DiscussionSummary> {
    await this.requireEnabledForNode(repoId);
    const data = await this.gql<{ createDiscussion: { discussion: RawSummary } }>(CREATE_DISCUSSION, {
      input: compact({ repositoryId: repoId, categoryId: input.categoryId, title: input.title, body: input.body }),
    });
    return toSummary(data.createDiscussion.discussion);
  }

  async comment(discussionId: string, body: string, replyToId?: string): Promise<CommentInfo> {
    await this.requireEnabledForNode(discussionId);
    const data = await this.gql<{ addDiscussionComment: { comment: RawComment } }>(ADD_DISCUSSION_COMMENT, {
      input: compact({ discussionId, body, replyToId }),
    });
    return toComment(data.addDiscussionComment.comment);
  }

  /** `pollOptionId` is a DiscussionPollOption node id. There is no un-vote route (DESIGN.md D14). */
  async vote(pollOptionId: string): Promise<void> {
    await this.requireEnabledForNode(pollOptionId);
    await this.gql(ADD_POLL_VOTE, { input: { pollOptionId } });
  }

  /** `commentId` is a DiscussionComment node id. */
  async markAnswer(commentId: string): Promise<void> {
    await this.requireEnabledForNode(commentId);
    await this.gql(MARK_ANSWER, { input: { id: commentId } });
  }

  /** Reopening takes no reason; a close reason is sent only with CLOSED. */
  async setState(discussionId: string, state: "OPEN" | "CLOSED", reason?: "RESOLVED" | "OUTDATED" | "DUPLICATE"): Promise<void> {
    await this.requireEnabledForNode(discussionId);
    if (state === "OPEN") {
      await this.gql(REOPEN_DISCUSSION, { input: { discussionId } });
      return;
    }
    await this.gql(CLOSE_DISCUSSION, { input: compact({ discussionId, reason }) });
  }
}
