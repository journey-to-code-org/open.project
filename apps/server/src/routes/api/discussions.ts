// Discussion routes (DESIGN.md 3.7 and 5.7). Every handler acts as the signed-in person (ADR 0003).
// Nothing from GitHub is stored except the discussion-to-issue id pair (ADR 0001, discussion_issue_links).
import {
  DiscussionsDisabledError,
  GateFailedError,
  NotFoundError,
  type ActingGateways,
  type DiscussionDetail,
  type IssueSummary,
  type RepoInfo,
} from "@open-project/core";
import type { FastifyInstance } from "fastify";
import { fragments, type ApiOptions } from "./shared";

type RepoParams = { owner: string; repo: string };
type NumberParams = RepoParams & { number: number };
type VisibilityConfirm = { visibilityConfirm?: "PUBLIC" };

/** The issue a converted discussion points to. `issue` is null when the viewer cannot read it. */
export interface DiscussionConversion {
  issue: { id: string; number: number; title: string; url: string; state: "OPEN" | "CLOSED" } | null;
}

/** GET /discussions/:number answers the detail plus the stored conversion, so the page can show it. */
export type DiscussionView = DiscussionDetail & { conversion: DiscussionConversion | null };

const MAX_BODY = 65536;

const repoParams = {
  type: "object",
  required: ["owner", "repo"],
  properties: { owner: fragments.owner, repo: fragments.repo },
} as const;

const numberParams = {
  type: "object",
  required: ["owner", "repo", "number"],
  properties: { owner: fragments.owner, repo: fragments.repo, number: fragments.num },
} as const;

const requiredBody = { type: "string", minLength: 1, maxLength: MAX_BODY } as const;
const visibilityConfirm = { type: "string", enum: ["PUBLIC"] } as const;

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/**
 * A write on a PUBLIC repository needs visibilityConfirm "PUBLIC" in its body (DESIGN.md 5.0, rule 6).
 * The visibility is the one GitHub just returned, never one the client sent.
 */
export function requireVisibilityConfirm(repo: Pick<RepoInfo, "visibility" | "nameWithOwner">, confirm: string | undefined): void {
  if (repo.visibility === "PUBLIC" && confirm !== "PUBLIC") {
    throw new GateFailedError("visibility", `${repo.nameWithOwner} is public. Confirm the public write with visibilityConfirm "PUBLIC".`);
  }
}

/**
 * Re-reads the repository before any write, so a disabled repository is refused before GitHub is
 * asked to change anything (DESIGN.md 3.7, critic 3 item 30).
 */
async function writableRepo(gw: ActingGateways, owner: string, name: string): Promise<RepoInfo> {
  const repo = await gw.repos.getRepo(owner, name);
  if (!repo.hasDiscussionsEnabled) throw new DiscussionsDisabledError("Discussions are not enabled on this repository");
  return repo;
}

/** The issue body for a conversion. It always carries the discussion's URL (DESIGN.md 3.7). */
export function conversionBody(detail: Pick<DiscussionDetail, "url" | "body">, body: string | undefined): string {
  const footer = `\n\n---\nConverted from discussion ${detail.url}`;
  const base = body ?? detail.body;
  if (body !== undefined && body.includes(detail.url)) return body.slice(0, MAX_BODY);
  return base.slice(0, Math.max(0, MAX_BODY - footer.length)) + footer;
}

function issueRef(issue: Pick<IssueSummary, "id" | "number" | "title" | "url" | "state">): NonNullable<DiscussionConversion["issue"]> {
  return { id: issue.id, number: issue.number, title: issue.title, url: issue.url, state: issue.state };
}

function stateFilter(state: "open" | "closed" | "all" | undefined): ("OPEN" | "CLOSED")[] | undefined {
  if (state === "closed") return ["CLOSED"];
  if (state === "all") return undefined;
  return ["OPEN"];
}

export async function discussionRoutes(app: FastifyInstance, opts: ApiOptions) {
  const gw = (githubId: number | null) => opts.github.forUser(githubId!);
  /** Conversions in flight, by discussion id. One replica is assumed (D11), so a second click waits for the first. */
  const converting = new Set<string>();

  /** Category[] wrapped in an object (the web api stub's shape). 409 when Discussions are off. */
  app.get<{ Params: RepoParams }>("/api/repos/:owner/:repo/discussion-categories", { schema: { params: repoParams } }, async (req) => {
    const categories = await (await gw(req.githubId)).discussions.categories(req.params.owner, req.params.repo);
    return { categories };
  });

  app.get<{ Params: RepoParams; Querystring: { categoryId?: string; answered?: boolean; state?: "open" | "closed" | "all"; cursor?: string } }>(
    "/api/repos/:owner/:repo/discussions",
    {
      schema: {
        params: repoParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            categoryId: fragments.node,
            answered: { type: "boolean" },
            state: { type: "string", enum: ["open", "closed", "all"], default: "open" },
            cursor: fragments.cursor,
          },
        },
      },
    },
    async (req) => {
      const q = req.query;
      return (await gw(req.githubId)).discussions.list(req.params.owner, req.params.repo, {
        categoryId: q.categoryId,
        answered: q.answered,
        states: stateFilter(q.state),
        first: 25,
        after: q.cursor ?? null,
      });
    },
  );

  app.post<{ Params: RepoParams; Body: { categoryId: string; title: string; body: string } & VisibilityConfirm }>(
    "/api/repos/:owner/:repo/discussions",
    {
      schema: {
        params: repoParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["categoryId", "title", "body"],
          properties: { categoryId: fragments.node, title: fragments.title, body: requiredBody, visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const repo = await writableRepo(g, req.params.owner, req.params.repo);
      requireVisibilityConfirm(repo, req.body.visibilityConfirm);
      const categories = await g.discussions.categories(req.params.owner, req.params.repo);
      if (!categories.some((c) => c.id === req.body.categoryId)) throw new NotFoundError("Category in this repository");
      const created = await g.discussions.create(repo.id, { categoryId: req.body.categoryId, title: req.body.title, body: req.body.body });
      return reply.code(201).send(created);
    },
  );

  app.get<{ Params: NumberParams }>("/api/repos/:owner/:repo/discussions/:number", { schema: { params: numberParams } }, async (req) => {
    const g = await gw(req.githubId);
    const detail = await g.discussions.get(req.params.owner, req.params.repo, req.params.number);
    const view: DiscussionView = { ...detail, conversion: await conversionOf(g, detail.id) };
    return view;
  });

  /**
   * The next page of a discussion's top-level comments (50, each with its first 20 replies), after the detail's
   * commentsNextCursor. By node id, which the page already has; GitHub answers 404 for a discussion the caller cannot read.
   */
  app.get<{ Params: { id: string }; Querystring: { cursor: string } }>(
    "/api/discussions/:id/comments",
    {
      schema: {
        params: { type: "object", required: ["id"], properties: { id: fragments.node } },
        querystring: { type: "object", required: ["cursor"], additionalProperties: false, properties: { cursor: fragments.cursor } },
      },
    },
    async (req) => {
      const g = await gw(req.githubId);
      const page = await g.discussions.comments(req.params.id, { first: 50, after: req.query.cursor });
      return { comments: page.items, nextCursor: page.nextCursor };
    },
  );

  async function conversionOf(g: ActingGateways, discussionId: string): Promise<DiscussionConversion | null> {
    const link = await opts.store.issueForDiscussion(discussionId);
    if (!link) return null;
    const issue = await g.issues.getByNodeId(link.issueId);
    return { issue: issue ? issueRef(issue) : null };
  }

  app.post<{ Params: NumberParams; Body: { body: string; replyToId?: string } & VisibilityConfirm }>(
    "/api/repos/:owner/:repo/discussions/:number/comments",
    {
      schema: {
        params: numberParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["body"],
          properties: { body: requiredBody, replyToId: fragments.node, visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const repo = await writableRepo(g, req.params.owner, req.params.repo);
      requireVisibilityConfirm(repo, req.body.visibilityConfirm);
      const detail = await g.discussions.get(req.params.owner, req.params.repo, req.params.number);
      const { replyToId } = req.body;
      // A reply goes to a top-level comment of this discussion (rule 14: the path names the parent).
      if (replyToId !== undefined && !detail.comments.some((c) => c.id === replyToId)) throw new NotFoundError("Comment in this discussion");
      const comment = await g.discussions.comment(detail.id, req.body.body, replyToId);
      return reply.code(201).send(comment);
    },
  );

  /** No un-vote route exists, so a public vote needs visibilityConfirm (DESIGN.md D14, critic 2 item 8). */
  app.post<{ Params: NumberParams; Body: { pollOptionId: string } & VisibilityConfirm }>(
    "/api/repos/:owner/:repo/discussions/:number/poll-votes",
    {
      schema: {
        params: numberParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["pollOptionId"],
          properties: { pollOptionId: fragments.node, visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const repo = await writableRepo(g, req.params.owner, req.params.repo);
      requireVisibilityConfirm(repo, req.body.visibilityConfirm);
      const detail = await g.discussions.get(req.params.owner, req.params.repo, req.params.number);
      if (!detail.poll || !detail.poll.options.some((o) => o.id === req.body.pollOptionId)) {
        throw new NotFoundError("Poll option in this discussion");
      }
      if (!detail.poll.viewerCanVote) throw httpError(422, "You cannot vote in this poll");
      await g.discussions.vote(req.body.pollOptionId);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: NumberParams; Body: { commentId: string } & VisibilityConfirm }>(
    "/api/repos/:owner/:repo/discussions/:number/answer",
    {
      schema: {
        params: numberParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["commentId"],
          properties: { commentId: fragments.node, visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      await writableRepo(g, req.params.owner, req.params.repo);
      const detail = await g.discussions.get(req.params.owner, req.params.repo, req.params.number);
      if (!detail.category.isAnswerable) throw httpError(422, "This discussion's category does not take answers");
      if (!detail.comments.some((c) => c.id === req.body.commentId)) throw new NotFoundError("Comment in this discussion");
      await g.discussions.markAnswer(req.body.commentId);
      return reply.code(204).send();
    },
  );

  app.put<{ Params: NumberParams; Body: { state: "OPEN" | "CLOSED"; reason?: "RESOLVED" | "OUTDATED" | "DUPLICATE" } & VisibilityConfirm }>(
    "/api/repos/:owner/:repo/discussions/:number/state",
    {
      schema: {
        params: numberParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["state"],
          properties: {
            state: { type: "string", enum: ["OPEN", "CLOSED"] },
            reason: { type: "string", enum: ["RESOLVED", "OUTDATED", "DUPLICATE"] },
            visibilityConfirm,
          },
        },
      },
    },
    async (req, reply) => {
      if (req.body.state === "OPEN" && req.body.reason !== undefined) throw httpError(400, "A reason applies only when closing");
      const g = await gw(req.githubId);
      await writableRepo(g, req.params.owner, req.params.repo);
      const detail = await g.discussions.get(req.params.owner, req.params.repo, req.params.number);
      await g.discussions.setState(detail.id, req.body.state, req.body.reason);
      return reply.code(204).send();
    },
  );

  /**
   * Convert to an issue (DESIGN.md 3.7, 5.7, D13). No discussion-to-issue mutation exists, so this is
   * createIssue (which adds the issue to the chosen boards, projectV2Ids), the stored link, addDiscussionComment
   * linking the issue, and an optional close. The link is stored right after createIssue, so a retry after a later failure finds the
   * issue instead of creating a second one.
   */
  app.post<{
    Params: NumberParams;
    Body: { title?: string; body?: string; labelIds?: string[]; projectIds?: string[]; closeDiscussion?: boolean } & VisibilityConfirm;
  }>(
    "/api/repos/:owner/:repo/discussions/:number/convert",
    {
      schema: {
        params: numberParams,
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: fragments.title,
            body: fragments.body,
            labelIds: { type: "array", maxItems: 20, uniqueItems: true, items: fragments.node },
            projectIds: { type: "array", maxItems: 5, uniqueItems: true, items: fragments.node },
            closeDiscussion: { type: "boolean", default: false },
            visibilityConfirm,
          },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const repo = await writableRepo(g, req.params.owner, req.params.repo);
      const detail = await g.discussions.get(req.params.owner, req.params.repo, req.params.number);

      const existing = await opts.store.issueForDiscussion(detail.id);
      if (existing) {
        const issue = await g.issues.getByNodeId(existing.issueId);
        if (!issue) throw httpError(409, "This discussion was already converted to an issue you cannot open");
        return reply.code(200).send({ issue, linked: true, existing: true });
      }

      if (!repo.hasIssuesEnabled) throw httpError(409, "Issues are not enabled on this repository");
      requireVisibilityConfirm(repo, req.body.visibilityConfirm);
      if (converting.has(detail.id)) throw httpError(409, "This discussion is already being converted");
      converting.add(detail.id);
      try {
        // The boards are added in the same createIssue call (CreateIssueInput.projectV2Ids).
        const issue = await g.issues.create(repo.id, {
          title: req.body.title ?? detail.title,
          body: conversionBody(detail, req.body.body),
          labelIds: req.body.labelIds,
          projectV2Ids: req.body.projectIds,
        });
        await opts.store.linkDiscussionIssue(detail.id, issue.id, req.githubId!);
        await g.discussions.comment(detail.id, `Converted to issue ${issue.url}`);
        if (req.body.closeDiscussion) await g.discussions.setState(detail.id, "CLOSED", "RESOLVED");
        return reply.code(201).send({ issue, linked: true });
      } finally {
        converting.delete(detail.id);
      }
    },
  );
}
