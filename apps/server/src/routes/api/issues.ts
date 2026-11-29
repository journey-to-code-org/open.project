import type { ActingGateways, IssueFilter, RepoInfo } from "@open-project/core";
import type { FastifyInstance } from "fastify";
import { fragments, type ApiOptions } from "./shared";
import {
  actingFor,
  assertVisibilityConfirmed,
  changedKeys,
  clientError,
  repoParams,
  visibilityConfirm,
  type RepoPathParams,
} from "./repos";

/**
 * Issue and sub-issue routes (DESIGN.md 5.3). Every handler acts as the signed-in person (ADR 0003) and
 * nothing is stored (ADR 0001). Routes take the issue :number and resolve it through get() before they
 * call a gateway with node ids (DESIGN.md 5.0).
 *
 * Writes that publish or change issue content on a PUBLIC repository need visibilityConfirm "PUBLIC"
 * (rule 6), checked against a fresh read of the repository (422, gate "visibility"). Removing a sub-issue
 * publishes nothing, so it is confirmed in the UI only.
 */

const nodeArray = (max: number) => ({ type: "array", maxItems: max, items: fragments.node }) as const;

const issueParams = {
  ...repoParams,
  required: ["owner", "repo", "number"],
  properties: { ...repoParams.properties, number: fragments.num },
} as const;

type IssueParams = RepoPathParams & { number: number };

const ISSUE_STATES = { open: ["OPEN"], closed: ["CLOSED"], all: undefined } as const;

export async function issueRoutes(app: FastifyInstance, opts: ApiOptions) {
  const gw = (githubId: number | null) => actingFor(opts, githubId);

  /** The repository read fresh, with the public-write rule applied. */
  async function repoForWrite(g: ActingGateways, p: RepoPathParams, confirm: unknown): Promise<RepoInfo> {
    const repo = await g.repos.getRepo(p.owner, p.repo);
    assertVisibilityConfirmed(repo, confirm);
    return repo;
  }

  /** Resolves the path's issue number to its node id. 404 when it is missing or not readable. */
  async function issueId(g: ActingGateways, p: IssueParams): Promise<string> {
    return (await g.issues.get(p.owner, p.repo, p.number)).id;
  }

  app.get<{
    Params: RepoPathParams;
    Querystring: { state?: "open" | "closed" | "all"; label?: string; milestone?: number; assignee?: string; cursor?: string };
  }>(
    "/api/repos/:owner/:repo/issues",
    {
      schema: {
        params: repoParams,
        querystring: {
          type: "object",
          properties: {
            state: { type: "string", enum: ["open", "closed", "all"], default: "open" },
            label: { type: "string", minLength: 1, maxLength: 100 },
            milestone: fragments.num,
            assignee: { type: "string", minLength: 1, maxLength: 39 },
            cursor: fragments.cursor,
          },
        },
      },
    },
    async (req) => {
      const q = req.query;
      const states = ISSUE_STATES[q.state ?? "open"];
      const filter: IssueFilter = {
        ...(states ? { states: [...states] } : {}),
        ...(q.label ? { labels: [q.label] } : {}),
        // IssueFilters.milestoneNumber is a String (schema:14795).
        ...(q.milestone !== undefined ? { milestoneNumber: String(q.milestone) } : {}),
        ...(q.assignee ? { assignee: q.assignee } : {}),
        first: 25,
        after: q.cursor || null,
      };
      return (await gw(req.githubId)).issues.list(req.params.owner, req.params.repo, filter);
    },
  );

  app.post<{
    Params: RepoPathParams;
    Body: {
      title: string;
      body?: string;
      labelIds?: string[];
      milestoneId?: string | null;
      assigneeIds?: string[];
      parentIssueNumber?: number;
      visibilityConfirm?: "PUBLIC";
    };
  }>(
    "/api/repos/:owner/:repo/issues",
    {
      schema: {
        params: repoParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["title"],
          properties: {
            title: fragments.title,
            body: fragments.body,
            labelIds: nodeArray(20),
            milestoneId: { ...fragments.node, type: ["string", "null"] },
            assigneeIds: nodeArray(10),
            parentIssueNumber: fragments.num,
            visibilityConfirm,
          },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const repo = await g.repos.getRepo(req.params.owner, req.params.repo);
      // hasIssuesEnabled gates issue creation (schema:33599, D13).
      if (!repo.hasIssuesEnabled) throw clientError(409, "Issues are turned off on this repository");
      assertVisibilityConfirmed(repo, req.body.visibilityConfirm);
      const b = req.body;
      const parentIssueId =
        b.parentIssueNumber !== undefined ? (await g.issues.get(req.params.owner, req.params.repo, b.parentIssueNumber)).id : undefined;
      const issue = await g.issues.create(repo.id, {
        title: b.title,
        ...(b.body !== undefined ? { body: b.body } : {}),
        ...(b.labelIds ? { labelIds: b.labelIds } : {}),
        ...(b.milestoneId !== undefined ? { milestoneId: b.milestoneId } : {}),
        ...(b.assigneeIds ? { assigneeIds: b.assigneeIds } : {}),
        ...(parentIssueId ? { parentIssueId } : {}),
      });
      return reply.code(201).send(issue);
    },
  );

  app.get<{ Params: IssueParams }>("/api/repos/:owner/:repo/issues/:number", { schema: { params: issueParams } }, async (req) =>
    (await gw(req.githubId)).issues.get(req.params.owner, req.params.repo, req.params.number),
  );

  app.patch<{
    Params: IssueParams;
    Body: {
      title?: string;
      body?: string;
      state?: "OPEN" | "CLOSED";
      labelIds?: string[];
      milestoneId?: string | null;
      visibilityConfirm?: "PUBLIC";
    };
  }>(
    "/api/repos/:owner/:repo/issues/:number",
    {
      schema: {
        params: issueParams,
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            title: fragments.title,
            body: fragments.body,
            state: { type: "string", enum: ["OPEN", "CLOSED"] },
            // The whole replacement set, so it must fit GitHub's per-issue limit of 100, not a page of 20.
            labelIds: nodeArray(100),
            milestoneId: { ...fragments.node, type: ["string", "null"] },
            visibilityConfirm,
          },
        },
      },
    },
    async (req, reply) => {
      if (changedKeys(req.body).length === 0) {
        return reply.code(400).send({ error: "Send at least one of title, body, state, labelIds or milestoneId" });
      }
      const g = await gw(req.githubId);
      await repoForWrite(g, req.params, req.body.visibilityConfirm);
      const id = await issueId(g, req.params);
      const { title, body, state, labelIds, milestoneId } = req.body;
      await g.issues.update(id, {
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(state !== undefined ? { state } : {}),
        // The label list replaces the set (UpdateIssueInput, schema:43488).
        ...(labelIds !== undefined ? { labelIds } : {}),
        ...(milestoneId !== undefined ? { milestoneId } : {}),
      });
      return reply.code(204).send();
    },
  );

  app.put<{
    Params: IssueParams;
    Body: { assigneeIds: string[]; expectedAssigneeIds: string[]; visibilityConfirm?: "PUBLIC" };
  }>(
    "/api/repos/:owner/:repo/issues/:number/assignees",
    {
      schema: {
        params: issueParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["assigneeIds", "expectedAssigneeIds"],
          properties: { assigneeIds: nodeArray(10), expectedAssigneeIds: nodeArray(10), visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      await repoForWrite(g, req.params, req.body.visibilityConfirm);
      const id = await issueId(g, req.params);
      // AssigneeConflictError (409) when GitHub's list differs from expectedAssigneeIds.
      await g.issues.setAssignees(id, req.body.assigneeIds, req.body.expectedAssigneeIds);
      return reply.code(204).send();
    },
  );

  app.get<{ Params: IssueParams; Querystring: { first?: number } }>(
    "/api/repos/:owner/:repo/issues/:number/comments",
    {
      schema: {
        params: issueParams,
        querystring: { type: "object", properties: { first: { type: "integer", minimum: 1, maximum: 100, default: 50 } } },
      },
    },
    async (req) => {
      const g = await gw(req.githubId);
      const id = await issueId(g, req.params);
      return g.issues.comments(id, req.query.first ?? 50);
    },
  );

  app.post<{ Params: IssueParams; Body: { body: string; visibilityConfirm?: "PUBLIC" } }>(
    "/api/repos/:owner/:repo/issues/:number/comments",
    {
      schema: {
        params: issueParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["body"],
          properties: { body: { type: "string", minLength: 1, maxLength: 65536 }, visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      if (req.body.body.trim() === "") return reply.code(400).send({ error: "A comment needs some text" });
      const g = await gw(req.githubId);
      await repoForWrite(g, req.params, req.body.visibilityConfirm);
      const id = await issueId(g, req.params);
      const comment = await g.issues.addComment(id, req.body.body);
      return reply.code(201).send(comment);
    },
  );

  app.post<{ Params: IssueParams; Body: { subIssueId: string; replaceParent?: boolean; visibilityConfirm?: "PUBLIC" } }>(
    "/api/repos/:owner/:repo/issues/:number/sub-issues",
    {
      schema: {
        params: issueParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["subIssueId"],
          properties: { subIssueId: fragments.node, replaceParent: { type: "boolean", default: false }, visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      await repoForWrite(g, req.params, req.body.visibilityConfirm);
      const id = await issueId(g, req.params);
      if (id === req.body.subIssueId) return reply.code(400).send({ error: "An issue cannot be its own sub-issue" });
      await g.issues.addSubIssue(id, req.body.subIssueId, req.body.replaceParent ?? false);
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: IssueParams & { subIssueId: string } }>(
    "/api/repos/:owner/:repo/issues/:number/sub-issues/:subIssueId",
    {
      schema: {
        params: { ...issueParams, required: [...issueParams.required, "subIssueId"], properties: { ...issueParams.properties, subIssueId: fragments.node } },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const id = await issueId(g, req.params);
      await g.issues.removeSubIssue(id, req.params.subIssueId);
      return reply.code(204).send();
    },
  );
}
