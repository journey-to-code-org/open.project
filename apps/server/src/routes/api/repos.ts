import {
  GateFailedError,
  NotFoundError,
  parseRepoGates,
  type ActingGateways,
  type RepoGateConfig,
  type RepoInfo,
} from "@open-project/core";
import type { FastifyInstance, FastifyReply } from "fastify";
import { fragments, type ApiOptions } from "./shared";

/**
 * Repository, label and milestone routes (DESIGN.md 5.2). Every handler acts as the signed-in person
 * (ADR 0003): GitHub decides what they may read and write. Nothing is stored (ADR 0001).
 *
 * Writes follow DESIGN.md section 8:
 * - rule 6 and 5.0: a write on a PUBLIC repository needs visibilityConfirm "PUBLIC", checked against a
 *   fresh read of repository.visibility (422, gate "visibility").
 * - rule 29, D24 and D40: label and milestone writes are refused (403) on a repository whose REPO_GATES
 *   entry lists them in denyWrites (potomac-hq lists both).
 */

/**
 * The plugin options. repoGates is the parsed REPO_GATES from config, passed by main.ts through ApiOptions.
 * When it is absent (tests), the routes parse process.env.REPO_GATES themselves, so the deny list holds
 * either way. config.ts has already refused a malformed value at boot.
 */
export interface RepoRouteOptions extends ApiOptions {
  repoGates?: RepoGateConfig[];
}

export type WriteArea = RepoGateConfig["denyWrites"][number];

/** The gate entries in force for these routes. */
export function resolveRepoGates(opts: RepoRouteOptions): RepoGateConfig[] {
  return opts.repoGates ?? parseRepoGates(process.env.REPO_GATES);
}

/**
 * The REPO_GATES entry for a repository, matched case-insensitively on the path name and on the
 * canonical nameWithOwner GitHub returned, so a renamed or differently cased path cannot dodge it.
 */
export function gateConfigFor(gates: RepoGateConfig[], ...names: (string | null | undefined)[]): RepoGateConfig | null {
  const wanted = new Set(names.filter((n): n is string => !!n).map((n) => n.toLowerCase()));
  return gates.find((g) => wanted.has(g.repository.toLowerCase())) ?? null;
}

/** An error whose status mapError keeps (a 4xx with a fixed, safe message). */
export function clientError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

/** Refuses a write area that the repository's REPO_GATES entry denies (rule 29, D40). */
export function assertWriteAllowed(gates: RepoGateConfig[], path: string, repo: RepoInfo, area: WriteArea): void {
  const config = gateConfigFor(gates, path, repo.nameWithOwner);
  if (config?.denyWrites.includes(area)) {
    throw clientError(403, `${area === "labels" ? "Label" : "Milestone"} changes are turned off for ${repo.nameWithOwner} by its release configuration`);
  }
}

/**
 * A write on a PUBLIC repository needs visibilityConfirm "PUBLIC" (DESIGN.md 5.0, rule 6). The visibility
 * is the fresh read in `repo`, never a value the client sent.
 */
export function assertVisibilityConfirmed(repo: RepoInfo, confirm: unknown): void {
  if (repo.visibility === "PUBLIC" && confirm !== "PUBLIC") {
    throw new GateFailedError("visibility", `${repo.nameWithOwner} is public. Confirm that this change will be visible to anyone.`);
  }
}

/** A real calendar date in YYYY-MM-DD. The schema checks the shape; this checks the date exists. */
export function isRealDate(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** The fields a body actually sets, ignoring visibilityConfirm. Fastify strips unknown keys, so an empty result is a 400. */
export function changedKeys(body: Record<string, unknown> | undefined): string[] {
  return Object.keys(body ?? {}).filter((k) => k !== "visibilityConfirm" && body![k] !== undefined);
}

export const visibilityConfirm = { type: "string", enum: ["PUBLIC"] } as const;

export const repoParams = {
  type: "object",
  required: ["owner", "repo"],
  properties: { owner: fragments.owner, repo: fragments.repo },
} as const;

export interface RepoPathParams {
  owner: string;
  repo: string;
}

/** The acting gateways for the signed-in person. */
export async function actingFor(opts: ApiOptions, githubId: number | null): Promise<ActingGateways> {
  return opts.github.forUser(githubId!);
}

type LabelBody = { name?: string; color?: string; description?: string; visibilityConfirm?: "PUBLIC" };
type MilestoneBody = {
  title?: string;
  description?: string;
  dueOn?: string | null;
  state?: "open" | "closed";
  visibilityConfirm?: "PUBLIC";
};

const MILESTONE_STATES = { open: "OPEN", closed: "CLOSED", all: "ALL" } as const;

export async function repoRoutes(app: FastifyInstance, opts: RepoRouteOptions) {
  const gates = resolveRepoGates(opts);
  const gw = (githubId: number | null) => actingFor(opts, githubId);
  const fullName = (p: RepoPathParams) => `${p.owner}/${p.repo}`;

  /**
   * The repository, plus the write areas its REPO_GATES entry denies (so the UI can hide those controls)
   * and whether it has a release configuration (so the UI offers the release tab). Configuration only:
   * no other part of the entry is sent.
   */
  const withPolicy = (p: RepoPathParams, repo: RepoInfo) => {
    const config = gateConfigFor(gates, fullName(p), repo.nameWithOwner);
    return { ...repo, denyWrites: config?.denyWrites ?? [], releaseConfigured: config !== null };
  };

  /** Re-reads the repository and applies the write rules for one area. */
  async function repoForWrite(
    g: ActingGateways,
    p: RepoPathParams,
    area: WriteArea,
    confirm: unknown,
  ): Promise<RepoInfo> {
    const repo = await g.repos.getRepo(p.owner, p.repo);
    assertWriteAllowed(gates, fullName(p), repo, area);
    assertVisibilityConfirmed(repo, confirm);
    return repo;
  }

  /**
   * A label id from the path must belong to the repository in the path, so the path's rules apply to it. The
   * label is read by id with its repository, so any label of the repository qualifies, however many it has.
   */
  async function assertLabelInRepo(g: ActingGateways, repo: RepoInfo, labelId: string): Promise<void> {
    const label = await g.repos.getLabel(labelId);
    if (!label || label.repositoryId !== repo.id) throw new NotFoundError(`Label in ${repo.nameWithOwner}`);
  }

  function badDate(reply: FastifyReply) {
    return reply.code(400).send({ error: "dueOn must be a real date in YYYY-MM-DD form" });
  }

  app.get<{ Params: { owner: string }; Querystring: { first?: number } }>(
    "/api/owners/:owner/repos",
    {
      schema: {
        params: { type: "object", required: ["owner"], properties: { owner: fragments.owner } },
        querystring: { type: "object", properties: { first: { type: "integer", minimum: 1, maximum: 100, default: 50 } } },
      },
    },
    async (req) => {
      const repos = await (await gw(req.githubId)).repos.listRepos(req.params.owner);
      return repos.slice(0, req.query.first ?? 50);
    },
  );

  app.get<{ Params: RepoPathParams }>("/api/repos/:owner/:repo", { schema: { params: repoParams } }, async (req) => {
    const repo = await (await gw(req.githubId)).repos.getRepo(req.params.owner, req.params.repo);
    return withPolicy(req.params, repo);
  });

  /** Repository assignable users for the issue assignee picker (D17; assignableUsers takes a query, schema:33248). */
  app.get<{ Params: RepoPathParams; Querystring: { q?: string; first?: number } }>(
    "/api/repos/:owner/:repo/assignees",
    {
      schema: {
        params: repoParams,
        querystring: {
          type: "object",
          properties: { q: { type: "string", maxLength: 100, default: "" }, first: { type: "integer", minimum: 1, maximum: 50, default: 20 } },
        },
      },
    },
    async (req) => {
      const q = (req.query.q ?? "").trim();
      const members = await (await gw(req.githubId)).repos.assignableUsers(req.params.owner, req.params.repo, q || undefined, req.query.first ?? 20);
      return { members };
    },
  );

  // ---- labels ----

  app.get<{ Params: RepoPathParams; Querystring: { first?: number } }>(
    "/api/repos/:owner/:repo/labels",
    {
      schema: {
        params: repoParams,
        querystring: { type: "object", properties: { first: { type: "integer", minimum: 1, maximum: 100, default: 100 } } },
      },
    },
    async (req) => {
      const g = await gw(req.githubId);
      const repo = await g.repos.getRepo(req.params.owner, req.params.repo);
      return g.repos.listLabels(repo.id, req.query.first ?? 100);
    },
  );

  const labelProps = {
    name: { type: "string", minLength: 1, maxLength: 50 },
    color: fragments.color,
    description: { type: "string", maxLength: 100 },
    visibilityConfirm,
  } as const;

  app.post<{ Params: RepoPathParams; Body: LabelBody & { name: string; color: string } }>(
    "/api/repos/:owner/:repo/labels",
    {
      schema: {
        params: repoParams,
        body: { type: "object", additionalProperties: false, required: ["name", "color"], properties: labelProps },
      },
    },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const repo = await repoForWrite(g, req.params, "labels", req.body.visibilityConfirm);
      const label = await g.repos.createLabel(repo.id, {
        name: req.body.name,
        color: req.body.color.toLowerCase(),
        ...(req.body.description !== undefined ? { description: req.body.description } : {}),
      });
      return reply.code(201).send(label);
    },
  );

  app.patch<{ Params: RepoPathParams & { labelId: string }; Body: LabelBody }>(
    "/api/repos/:owner/:repo/labels/:labelId",
    {
      schema: {
        params: { ...repoParams, required: ["owner", "repo", "labelId"], properties: { ...repoParams.properties, labelId: fragments.node } },
        body: { type: "object", additionalProperties: false, minProperties: 1, properties: labelProps },
      },
    },
    async (req, reply) => {
      if (changedKeys(req.body).length === 0) return reply.code(400).send({ error: "Send at least one of name, color or description" });
      const g = await gw(req.githubId);
      const repo = await repoForWrite(g, req.params, "labels", req.body.visibilityConfirm);
      await assertLabelInRepo(g, repo, req.params.labelId);
      const { name, color, description } = req.body;
      await g.repos.updateLabel(req.params.labelId, {
        ...(name !== undefined ? { name } : {}),
        ...(color !== undefined ? { color: color.toLowerCase() } : {}),
        ...(description !== undefined ? { description } : {}),
      });
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: RepoPathParams & { labelId: string } }>(
    "/api/repos/:owner/:repo/labels/:labelId",
    { schema: { params: { ...repoParams, required: ["owner", "repo", "labelId"], properties: { ...repoParams.properties, labelId: fragments.node } } } },
    async (req, reply) => {
      const g = await gw(req.githubId);
      // A delete removes content rather than publishing it, so it needs ConfirmDialog in the UI but no visibilityConfirm.
      const repo = await g.repos.getRepo(req.params.owner, req.params.repo);
      assertWriteAllowed(gates, fullName(req.params), repo, "labels");
      await assertLabelInRepo(g, repo, req.params.labelId);
      await g.repos.deleteLabel(req.params.labelId);
      return reply.code(204).send();
    },
  );

  // ---- milestones (GraphQL read, REST write; D15) ----

  app.get<{ Params: RepoPathParams; Querystring: { state?: "open" | "closed" | "all" } }>(
    "/api/repos/:owner/:repo/milestones",
    {
      schema: {
        params: repoParams,
        querystring: { type: "object", properties: { state: { type: "string", enum: ["open", "closed", "all"], default: "open" } } },
      },
    },
    async (req) => {
      const state = MILESTONE_STATES[req.query.state ?? "open"];
      return (await gw(req.githubId)).repos.listMilestones(req.params.owner, req.params.repo, state, 100);
    },
  );

  app.post<{ Params: RepoPathParams; Body: MilestoneBody & { title: string } }>(
    "/api/repos/:owner/:repo/milestones",
    {
      schema: {
        params: repoParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["title"],
          properties: { title: fragments.title, description: { type: "string", maxLength: 1000 }, dueOn: fragments.ymd, visibilityConfirm },
        },
      },
    },
    async (req, reply) => {
      if (req.body.dueOn && !isRealDate(req.body.dueOn)) return badDate(reply);
      const g = await gw(req.githubId);
      await repoForWrite(g, req.params, "milestones", req.body.visibilityConfirm);
      const milestone = await g.repos.createMilestone(req.params.owner, req.params.repo, {
        title: req.body.title,
        ...(req.body.description !== undefined ? { description: req.body.description } : {}),
        ...(req.body.dueOn ? { dueOn: req.body.dueOn } : {}),
      });
      return reply.code(201).send(milestone);
    },
  );

  const milestoneParams = {
    ...repoParams,
    required: ["owner", "repo", "number"],
    properties: { ...repoParams.properties, number: fragments.num },
  } as const;

  app.patch<{ Params: RepoPathParams & { number: number }; Body: MilestoneBody }>(
    "/api/repos/:owner/:repo/milestones/:number",
    {
      schema: {
        params: milestoneParams,
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            title: fragments.title,
            description: { type: "string", maxLength: 1000 },
            dueOn: { ...fragments.ymd, type: ["string", "null"] },
            state: { type: "string", enum: ["open", "closed"] },
            visibilityConfirm,
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body;
      if (changedKeys(body).length === 0) {
        return reply.code(400).send({ error: "Send at least one of title, description, dueOn or state" });
      }
      if (typeof body.dueOn === "string" && !isRealDate(body.dueOn)) return badDate(reply);
      const g = await gw(req.githubId);
      await repoForWrite(g, req.params, "milestones", body.visibilityConfirm);
      await g.repos.updateMilestone(req.params.owner, req.params.repo, req.params.number, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.dueOn !== undefined ? { dueOn: body.dueOn } : {}),
        ...(body.state !== undefined ? { state: body.state } : {}),
      });
      return reply.code(204).send();
    },
  );

  app.delete<{ Params: RepoPathParams & { number: number } }>(
    "/api/repos/:owner/:repo/milestones/:number",
    { schema: { params: milestoneParams } },
    async (req, reply) => {
      const g = await gw(req.githubId);
      const repo = await g.repos.getRepo(req.params.owner, req.params.repo);
      assertWriteAllowed(gates, fullName(req.params), repo, "milestones");
      await g.repos.deleteMilestone(req.params.owner, req.params.repo, req.params.number);
      return reply.code(204).send();
    },
  );
}
