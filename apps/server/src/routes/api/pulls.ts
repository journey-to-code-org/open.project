// Pull request, review, merge and release routes (DESIGN.md 3.6 and 5.6).
//
// Every handler acts as the signed-in person through their own token (ADR 0003), so GitHub decides what they
// may read and write. On top of that these routes apply the release policy of REPO_GATES (DESIGN.md 5.4):
// merges are evaluated by evaluateGates on the server, a merge into main is accepted only from the staging
// branch of the same repository with the typed version and a caller in mainMergers, and a repository without
// an entry is default-deny for merges. Nothing here stores GitHub data (ADR 0001).
import {
  evaluateGates,
  GateFailedError,
  HeadMovedError,
  NotFoundError,
  openReleasePr,
  parseRepoGates,
  releaseStatus,
  sectionHasEntries,
  versionOf,
  type ActingGateways,
  type GateInput,
  type PullDetail,
  type PullSummary,
  type RepoGateConfig,
  type RepoInfo,
} from "@open-project/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { fragments, type ApiOptions } from "./shared";

export interface PullRouteOptions extends ApiOptions {
  /**
   * Parsed REPO_GATES (config.ts), passed by main.ts through ApiOptions. When absent (tests) it is read from
   * the environment here; config.ts has already refused a malformed value at boot (rule 28).
   */
  repoGates?: RepoGateConfig[];
}

/** Everything evaluateGates needs except the two choices made in the merge dialog. */
export type GateFacts = Omit<GateInput, "method" | "confirm">;

type MergeMethod = "MERGE" | "SQUASH" | "REBASE";
type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
type StateFilter = "open" | "closed" | "merged" | "all";

const PAGE_SIZE = 25;
const STATES: Record<StateFilter, PullSummary["state"][] | undefined> = {
  open: ["OPEN"],
  closed: ["CLOSED"],
  merged: ["MERGED"],
  all: undefined,
};

/** Branch types for changelog PRs (potomac-hq conventions.md:11; DESIGN.md D28). */
const CHANGELOG_BRANCH = "^(feat|fix|chore|docs)/[a-z0-9][a-z0-9-]{0,59}$";
/** The PR title is the commit subject: a type prefix, one line (conventions.md:47-51; critic 2 item 23). */
const COMMIT_SUBJECT = "^(feat|fix|chore|docs)(\\([A-Za-z0-9._/-]+\\))?!?: [^\\r\\n]+$";
const APP_NAME = /open[\s._-]?project/i;
const NO_CONFIG = "This repository has no release gate configuration, so merges from open.project are refused (default-deny)";

// ---- schema fragments (DESIGN.md 5.0) ----

/** $branch: the shared pattern, and never "..". */
const branch = { ...fragments.branch, not: { pattern: "\\.\\." } } as const;
const visibilityConfirm = { type: "string", enum: ["PUBLIC"] } as const;
const text = (minLength: number, maxLength: number) => ({ type: "string", minLength, maxLength }) as const;
const oneLine = (minLength: number, maxLength: number) => ({ type: "string", minLength, maxLength, pattern: "^[^\\r\\n]+$" }) as const;
const objectOf = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});
const repoParams = objectOf({ owner: fragments.owner, repo: fragments.repo }, ["owner", "repo"]);
const pullParams = objectOf({ owner: fragments.owner, repo: fragments.repo, number: fragments.num }, ["owner", "repo", "number"]);
const threadParams = objectOf(
  { owner: fragments.owner, repo: fragments.repo, number: fragments.num, threadId: fragments.node },
  ["owner", "repo", "number", "threadId"],
);

type RepoParams = { owner: string; repo: string };
type PullParams = RepoParams & { number: number };
type ThreadParams = PullParams & { threadId: string };
type Confirmable = { visibilityConfirm?: "PUBLIC" };

// ---- policy helpers ----

/** A client error that the shared error handler returns as 400 with this message. */
function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

const sameName = (a: string | null | undefined, b: string | null | undefined) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/** The REPO_GATES entry for owner/name. GitHub names are compared without case. */
export function gateConfigFor(gates: readonly RepoGateConfig[], owner: string, name: string): RepoGateConfig | null {
  return gates.find((g) => sameName(g.repository, `${owner}/${name}`)) ?? null;
}

/** owner/name of the repository a pull request URL points at (https://github.com/OWNER/REPO/pull/N). */
export function nameWithOwnerOfPullUrl(url: string | null | undefined): string | null {
  const m = typeof url === "string" ? /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url) : null;
  return m?.[1] ?? null;
}

/**
 * The REPO_GATES entry matched on the path name or on any canonical name GitHub returned (the pull
 * request's URL, the repository's nameWithOwner). GitHub still resolves a former owner or repository name
 * after a rename, so the path alone would let a write on the gated repository run without its gates.
 */
export function canonicalGateConfig(
  gates: readonly RepoGateConfig[],
  owner: string,
  name: string,
  ...canonical: (string | null | undefined)[]
): RepoGateConfig | null {
  return gateConfigFor(gates, owner, name) ?? gates.find((g) => canonical.some((n) => sameName(g.repository, n))) ?? null;
}

/**
 * A write that creates or changes content on a PUBLIC repository needs visibilityConfirm "PUBLIC". The
 * visibility is read again from GitHub for every write (DESIGN.md 5.0, rule 6).
 */
function requireVisibilityConfirm(repo: RepoInfo, confirm: string | undefined): void {
  if (repo.visibility === "PUBLIC" && confirm !== "PUBLIC") {
    throw new GateFailedError("visibility", `${repo.nameWithOwner} is public. Confirm that this will be visible to anyone.`);
  }
}

/**
 * The hard rule for releases, checked before evaluateGates and before any write: a pull request into the
 * main branch merges only when its head is the staging branch of this same repository (rule 7, rule 27).
 */
function assertReleaseSource(config: RepoGateConfig, pull: PullDetail): void {
  if (pull.baseRef !== config.mainBranch) return;
  const fromStaging = pull.headRef === config.stagingBranch && !pull.isCrossRepository && sameName(pull.headRepository, config.repository);
  if (!fromStaging) {
    throw new GateFailedError("release-head", `Only ${config.stagingBranch} from ${config.repository} may merge into ${config.mainBranch}`);
  }
}

function assertThreadInPull(pull: PullDetail, threadId: string): void {
  if (!pull.threads.some((t) => t.id === threadId)) throw new NotFoundError("Review thread on this pull request");
}

function safeVersion(packageJson: string | null): string | null {
  if (packageJson === null) return null;
  try {
    return versionOf(packageJson);
  } catch {
    return null;
  }
}

/**
 * Version facts for a release (base is the main branch). potomac-hq's check.mjs:22-29 reads one CHANGELOG.md
 * and one package.json, both from the pull request's checkout, so both come from the head commit here: the
 * version section must have entries and Unreleased must be empty (mainUnreleasedHasEntries is "Unreleased,
 * for a base of main").
 */
async function releaseFacts(
  gw: ActingGateways,
  config: RepoGateConfig,
  owner: string,
  name: string,
  pull: PullDetail,
): Promise<Pick<GateInput, "headVersion" | "headVersionHasEntries" | "mainUnreleasedHasEntries">> {
  if (pull.baseRef !== config.mainBranch || !pull.headOid) {
    return { headVersion: null, headVersionHasEntries: null, mainUnreleasedHasEntries: null };
  }
  const oid = pull.headOid;
  const [pkg, changelog] = await Promise.all([
    config.versionFile ? gw.repos.readFile(owner, name, oid, config.versionFile) : Promise.resolve(null),
    config.changelogFile ? gw.repos.readFile(owner, name, oid, config.changelogFile) : Promise.resolve(null),
  ]);
  const headVersion = safeVersion(pkg);
  return {
    headVersion,
    headVersionHasEntries: changelog === null || headVersion === null ? null : sectionHasEntries(changelog, headVersion),
    mainUnreleasedHasEntries: changelog === null ? null : sectionHasEntries(changelog, "Unreleased"),
  };
}

/**
 * GateInput without the method and the typed confirm (core-c, WAVE1-REPORTS): headRepository from the
 * summary, allowedMethods from PullDetail.allowedMergeMethods, viewerLogin from the signed-in person, and the
 * changed files from the detail (all pages, at most 3,000).
 */
async function gateFacts(
  gw: ActingGateways,
  config: RepoGateConfig,
  owner: string,
  name: string,
  pull: PullDetail,
  viewerLogin: string | null,
): Promise<GateFacts> {
  return {
    config,
    baseRef: pull.baseRef,
    headRef: pull.headRef,
    isDraft: pull.isDraft,
    state: pull.state,
    mergeable: pull.mergeable,
    authorLogin: pull.author,
    isCrossRepository: pull.isCrossRepository,
    headRepository: pull.headRepository,
    mergeStateStatus: pull.mergeStateStatus,
    allowedMethods: pull.allowedMergeMethods,
    // GitHub's answer for the caller (PullRequest.viewerDidAuthor), never the stored login.
    viewerDidAuthor: pull.viewerDidAuthor,
    viewerLogin,
    changedFiles: pull.files.map((f) => f.path),
    checks: pull.checks,
    ...(await releaseFacts(gw, config, owner, name, pull)),
  };
}

// ---- routes ----

export async function pullRoutes(app: FastifyInstance, opts: PullRouteOptions) {
  const gates: readonly RepoGateConfig[] = opts.repoGates ?? parseRepoGates(process.env.REPO_GATES);
  const gw = (req: FastifyRequest) => opts.github.forUser(req.githubId!);
  const loginOf = async (req: FastifyRequest) => (await opts.store.getUser(req.githubId!))?.login ?? null;
  const configOf = (p: RepoParams) => gateConfigFor(gates, p.owner, p.repo);

  // ---- reads ----

  /** The PR queue. The gate configuration comes along so the queue can show the gates a summary decides. */
  app.get<{ Params: RepoParams; Querystring: { state?: StateFilter; base?: string; cursor?: string } }>(
    "/api/repos/:owner/:repo/pulls",
    {
      schema: {
        params: repoParams,
        querystring: objectOf({ state: { type: "string", enum: ["open", "closed", "merged", "all"], default: "open" }, base: branch, cursor: fragments.cursor }),
      },
    },
    async (req) => {
      const { owner, repo } = req.params;
      const page = await (await gw(req)).pulls.list(owner, repo, {
        states: STATES[req.query.state ?? "open"],
        baseRef: req.query.base,
        first: PAGE_SIZE,
        after: req.query.cursor ?? null,
      });
      return { ...page, config: configOf(req.params) };
    },
  );

  /** PullDetail, with whether the viewer wrote it (self-approval) and the repository visibility (warnings). */
  app.get<{ Params: PullParams }>("/api/repos/:owner/:repo/pulls/:number", { schema: { params: pullParams } }, async (req) => {
    const { owner, repo, number } = req.params;
    const g = await gw(req);
    const [pull, info, login] = await Promise.all([g.pulls.get(owner, repo, number), g.repos.getRepo(owner, repo), loginOf(req)]);
    return { ...pull, viewerLogin: login, visibility: info.visibility };
  });

  /** The facts the merge dialog evaluates with evaluateGates. The server evaluates them again on merge. */
  app.get<{ Params: PullParams }>("/api/repos/:owner/:repo/pulls/:number/gates", { schema: { params: pullParams } }, async (req) => {
    const { owner, repo, number } = req.params;
    const g = await gw(req);
    const [pull, login] = await Promise.all([g.pulls.get(owner, repo, number), loginOf(req)]);
    const config = canonicalGateConfig(gates, owner, repo, nameWithOwnerOfPullUrl(pull.url));
    return { facts: config ? await gateFacts(g, config, owner, repo, pull, login) : null };
  });

  /** Changed files with their patch, through REST (PullRequestChangedFile has no patch). At most 3,000 files. */
  app.get<{ Params: PullParams; Querystring: { page?: number; perPage?: number } }>(
    "/api/repos/:owner/:repo/pulls/:number/files",
    {
      schema: {
        params: pullParams,
        querystring: objectOf({
          page: { type: "integer", minimum: 1, maximum: 3000, default: 1 },
          perPage: { type: "integer", minimum: 1, maximum: 100, default: 100 },
        }),
      },
    },
    async (req) => {
      const { owner, repo, number } = req.params;
      return (await gw(req)).pulls.files(owner, repo, number, req.query.page ?? 1, req.query.perPage ?? 100);
    },
  );

  /** Reviewer suggestions: the repository's assignable users, searched by GitHub (schema:33248). */
  app.get<{ Params: RepoParams; Querystring: { q?: string } }>(
    "/api/repos/:owner/:repo/reviewer-suggestions",
    { schema: { params: repoParams, querystring: objectOf({ q: { type: "string", maxLength: 100, default: "" } }) } },
    async (req) => {
      const { owner, repo } = req.params;
      const query = req.query.q?.trim();
      return { users: await (await gw(req)).repos.assignableUsers(owner, repo, query ? query : undefined, 20) };
    },
  );

  /** Check runs and statuses at a branch head. The default is the staging branch, else the default branch. */
  app.get<{ Params: RepoParams; Querystring: { ref?: string } }>(
    "/api/repos/:owner/:repo/checks",
    { schema: { params: repoParams, querystring: objectOf({ ref: branch }) } },
    async (req) => {
      const { owner, repo } = req.params;
      const g = await gw(req);
      const ref = req.query.ref ?? configOf(req.params)?.stagingBranch ?? (await g.repos.getRepo(owner, repo)).defaultBranch;
      if (!ref) throw new NotFoundError("A branch to read checks from");
      return g.repos.branchChecks(owner, repo, `refs/heads/${ref}`);
    },
  );

  /** Staging against main (DESIGN.md 3.6). Repositories without a REPO_GATES entry have no release view. */
  app.get<{ Params: RepoParams }>("/api/repos/:owner/:repo/release", { schema: { params: repoParams } }, async (req) => {
    const { owner, repo } = req.params;
    const config = configOf(req.params);
    if (!config) throw new NotFoundError("Release configuration for this repository");
    const g = await gw(req);
    const [status, info] = await Promise.all([releaseStatus({ repos: g.repos, pulls: g.pulls }, config, owner, repo), g.repos.getRepo(owner, repo)]);
    return { ...status, visibility: info.visibility };
  });

  // ---- pull request writes ----

  /** Opens a pull request. Into main only from staging; into the default branch only with a REPO_GATES entry. */
  app.post<{ Params: RepoParams; Body: { title: string; body?: string; baseRef: string; headRef: string; draft?: boolean } & Confirmable }>(
    "/api/repos/:owner/:repo/pulls",
    {
      schema: {
        params: repoParams,
        body: objectOf(
          { title: oneLine(1, 256), body: fragments.body, baseRef: branch, headRef: branch, draft: { type: "boolean", default: false }, visibilityConfirm },
          ["title", "baseRef", "headRef"],
        ),
      },
    },
    async (req, reply) => {
      const { owner, repo } = req.params;
      const { baseRef, headRef } = req.body;
      const g = await gw(req);
      const info = await g.repos.getRepo(owner, repo);
      const config = canonicalGateConfig(gates, owner, repo, info.nameWithOwner);
      if (config && baseRef === config.mainBranch && headRef !== config.stagingBranch) {
        throw new GateFailedError("release-head", `Only ${config.stagingBranch} may open a pull request into ${config.mainBranch}`);
      }
      if (!config && info.defaultBranch !== null && baseRef === info.defaultBranch) {
        throw new GateFailedError("config", `No release gate configuration exists, so pull requests into ${baseRef} are refused (default-deny)`);
      }
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      const pr = await g.pulls.create(info.id, { title: req.body.title, body: req.body.body ?? "", baseRef, headRef, draft: req.body.draft ?? false });
      return reply.code(201).send(pr);
    },
  );

  /**
   * The changelog PR (DESIGN.md 3.6): one "- <line>" bullet under ## [Unreleased] on a new branch from
   * staging. The server builds the bullet. One createChangelogPr call; the step order lives in the gateway.
   */
  app.post<{ Params: RepoParams; Body: { title: string; body?: string; line: string; branch: string } & Confirmable }>(
    "/api/repos/:owner/:repo/changelog-prs",
    {
      schema: {
        params: repoParams,
        body: objectOf(
          {
            title: { type: "string", minLength: 1, maxLength: 256, pattern: COMMIT_SUBJECT },
            body: fragments.body,
            line: oneLine(1, 300),
            branch: { type: "string", maxLength: 65, pattern: CHANGELOG_BRANCH },
            visibilityConfirm,
          },
          ["title", "line", "branch"],
        ),
      },
    },
    async (req, reply) => {
      const { owner, repo } = req.params;
      const config = configOf(req.params);
      if (!config?.changelogFile) throw new NotFoundError("Changelog configuration for this repository");
      const line = req.body.line.trim();
      if (line === "") throw badRequest("Write the changelog line");
      if (line.startsWith("#") || line.startsWith("[")) throw badRequest("A changelog line may not start with # or [");
      if (APP_NAME.test(req.body.title)) throw badRequest("Leave the app's name out of the commit subject");
      const g = await gw(req);
      const info = await g.repos.getRepo(owner, repo);
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      const pr = await g.pulls.createChangelogPr({
        repoId: info.id,
        owner: info.owner,
        name: info.name,
        baseRef: config.stagingBranch,
        branch: req.body.branch,
        title: req.body.title,
        body: req.body.body ?? "",
        changelogFile: config.changelogFile,
        line,
      });
      return reply.code(201).send(pr);
    },
  );

  /** Opens staging into main. The typed confirm must equal the staging version (gate "confirm"). */
  app.post<{ Params: RepoParams; Body: { confirm: string } & Confirmable }>(
    "/api/repos/:owner/:repo/release-pr",
    { schema: { params: repoParams, body: objectOf({ confirm: text(1, 40), visibilityConfirm }, ["confirm"]) } },
    async (req, reply) => {
      const { owner, repo } = req.params;
      const config = configOf(req.params);
      if (!config) throw new NotFoundError("Release configuration for this repository");
      const g = await gw(req);
      const info = await g.repos.getRepo(owner, repo);
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      const pr = await openReleasePr({ repos: g.repos, pulls: g.pulls }, config, info.owner, info.name, req.body.confirm);
      return reply.code(201).send(pr);
    },
  );

  // ---- review workspace ----

  /**
   * Submits a review, or the viewer's pending review when one exists. COMMENT and REQUEST_CHANGES need a
   * body. Approving one's own pull request is refused by the gateway before anything is sent (gate
   * "self-approval"). An optional expectedHeadOid refuses a review of a head the reviewer has not seen.
   */
  app.post<{ Params: PullParams; Body: { event: ReviewEvent; body?: string; expectedHeadOid?: string } & Confirmable }>(
    "/api/repos/:owner/:repo/pulls/:number/reviews",
    {
      schema: {
        params: pullParams,
        body: objectOf(
          { event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] }, body: fragments.body, expectedHeadOid: fragments.hex40, visibilityConfirm },
          ["event"],
        ),
      },
    },
    async (req, reply) => {
      const { owner, repo, number } = req.params;
      const { event } = req.body;
      const body = req.body.body ?? "";
      if (event !== "APPROVE" && body.trim() === "") {
        throw badRequest(event === "REQUEST_CHANGES" ? "Say what needs to change" : "Write a comment for the review");
      }
      const g = await gw(req);
      const [pull, info] = await Promise.all([g.pulls.get(owner, repo, number), g.repos.getRepo(owner, repo)]);
      if (req.body.expectedHeadOid !== undefined && pull.headOid !== req.body.expectedHeadOid) throw new HeadMovedError();
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      const { expectedHeadOid } = req.body;
      await g.pulls.submitReview(pull.id, {
        event,
        ...(body === "" ? {} : { body }),
        // GitHub ties the review to this commit, so a push after the check above cannot ride on it.
        ...(expectedHeadOid !== undefined ? { expectedHeadOid } : {}),
      });
      return reply.code(201).send({ submitted: true });
    },
  );

  /**
   * An inline comment on a diff line. It joins the viewer's pending review, which is created when needed. An
   * optional expectedHeadOid refuses a line chosen on a diff that is no longer the head, and starts a new
   * pending review on that commit.
   */
  app.post<{ Params: PullParams; Body: { path: string; line: number; side: "LEFT" | "RIGHT"; body: string; expectedHeadOid?: string } & Confirmable }>(
    "/api/repos/:owner/:repo/pulls/:number/threads",
    {
      schema: {
        params: pullParams,
        body: objectOf(
          {
            path: text(1, 512),
            line: { type: "integer", minimum: 1, maximum: 100000 },
            side: { type: "string", enum: ["LEFT", "RIGHT"] },
            body: text(1, 65536),
            expectedHeadOid: fragments.hex40,
            visibilityConfirm,
          },
          ["path", "line", "side", "body"],
        ),
      },
    },
    async (req, reply) => {
      const { owner, repo, number } = req.params;
      if (req.body.body.trim() === "") throw badRequest("Write the comment");
      const g = await gw(req);
      const [pull, info] = await Promise.all([g.pulls.get(owner, repo, number), g.repos.getRepo(owner, repo)]);
      if (!pull.files.some((f) => f.path === req.body.path)) throw badRequest("That file is not part of this pull request");
      const { expectedHeadOid } = req.body;
      if (expectedHeadOid !== undefined && pull.headOid !== expectedHeadOid) throw new HeadMovedError();
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      await g.pulls.addThread(pull.id, {
        path: req.body.path,
        line: req.body.line,
        side: req.body.side,
        body: req.body.body,
        ...(expectedHeadOid !== undefined ? { expectedHeadOid } : {}),
      });
      return reply.code(201).send({ added: true });
    },
  );

  /** A reply posts at once. The thread must belong to the pull request in the path. */
  app.post<{ Params: ThreadParams; Body: { body: string } & Confirmable }>(
    "/api/repos/:owner/:repo/pulls/:number/threads/:threadId/replies",
    { schema: { params: threadParams, body: objectOf({ body: text(1, 65536), visibilityConfirm }, ["body"]) } },
    async (req, reply) => {
      const { owner, repo, number, threadId } = req.params;
      if (req.body.body.trim() === "") throw badRequest("Write the reply");
      const g = await gw(req);
      const [pull, info] = await Promise.all([g.pulls.get(owner, repo, number), g.repos.getRepo(owner, repo)]);
      assertThreadInPull(pull, threadId);
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      await g.pulls.replyToThread(threadId, req.body.body);
      return reply.code(201).send({ replied: true });
    },
  );

  app.put<{ Params: ThreadParams; Body: { resolved: boolean } }>(
    "/api/repos/:owner/:repo/pulls/:number/threads/:threadId/resolved",
    { schema: { params: threadParams, body: objectOf({ resolved: { type: "boolean" } }, ["resolved"]) } },
    async (req, reply) => {
      const { owner, repo, number, threadId } = req.params;
      const g = await gw(req);
      assertThreadInPull(await g.pulls.get(owner, repo, number), threadId);
      await g.pulls.setThreadResolved(threadId, req.body.resolved);
      return reply.code(204).send();
    },
  );

  /** union: true, so existing requests stay (schema:36512). */
  app.post<{ Params: PullParams; Body: { userIds: string[] } }>(
    "/api/repos/:owner/:repo/pulls/:number/review-requests",
    {
      schema: {
        params: pullParams,
        body: objectOf({ userIds: { type: "array", minItems: 1, maxItems: 10, uniqueItems: true, items: fragments.node } }, ["userIds"]),
      },
    },
    async (req, reply) => {
      const { owner, repo, number } = req.params;
      const g = await gw(req);
      const pull = await g.pulls.get(owner, repo, number);
      await g.pulls.requestReviewers(pull.id, req.body.userIds);
      return reply.code(204).send();
    },
  );

  app.put<{ Params: PullParams; Body: { draft: boolean } }>(
    "/api/repos/:owner/:repo/pulls/:number/draft",
    { schema: { params: pullParams, body: objectOf({ draft: { type: "boolean" } }, ["draft"]) } },
    async (req, reply) => {
      const { owner, repo, number } = req.params;
      const g = await gw(req);
      const pull = await g.pulls.get(owner, repo, number);
      if (pull.state !== "OPEN") throw new GateFailedError("open", "Only an open pull request can change its draft state");
      await g.pulls.setDraft(pull.id, req.body.draft);
      return reply.code(204).send();
    },
  );

  /**
   * Labels and milestone on a pull request (D46). labelIds replaces the set, as on issues; milestoneId null clears it.
   * A merged pull request still takes labels, as on GitHub. A PUBLIC repository needs visibilityConfirm (rule 6).
   */
  app.patch<{ Params: PullParams; Body: { labelIds?: string[]; milestoneId?: string | null } & Confirmable }>(
    "/api/repos/:owner/:repo/pulls/:number",
    {
      schema: {
        params: pullParams,
        body: {
          ...objectOf({
            // The whole replacement set, so it must fit GitHub's limit of 100 labels, as on issues.
            labelIds: { type: "array", maxItems: 100, uniqueItems: true, items: fragments.node },
            milestoneId: { ...fragments.node, type: ["string", "null"] },
            visibilityConfirm,
          }),
          anyOf: [{ required: ["labelIds"] }, { required: ["milestoneId"] }],
        },
      },
    },
    async (req, reply) => {
      const { owner, repo, number } = req.params;
      const g = await gw(req);
      const [pull, info] = await Promise.all([g.pulls.get(owner, repo, number), g.repos.getRepo(owner, repo)]);
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      const { labelIds, milestoneId } = req.body;
      await g.pulls.updateMeta(pull.id, {
        ...(labelIds !== undefined ? { labelIds } : {}),
        ...(milestoneId !== undefined ? { milestoneId } : {}),
      });
      return reply.code(204).send();
    },
  );

  /**
   * Merges the base into the head with expectedHeadOid. Refused for staging into main (staging is never
   * updated from main here; critic 2 item 22) and where REPO_GATES denies branch writes (rule 29).
   */
  app.post<{ Params: PullParams; Body: { expectedHeadOid: string } }>(
    "/api/repos/:owner/:repo/pulls/:number/update-branch",
    { schema: { params: pullParams, body: objectOf({ expectedHeadOid: fragments.hex40 }, ["expectedHeadOid"]) } },
    async (req, reply) => {
      const { owner, repo, number } = req.params;
      const g = await gw(req);
      const pull = await g.pulls.get(owner, repo, number);
      const config = canonicalGateConfig(gates, owner, repo, nameWithOwnerOfPullUrl(pull.url));
      if (config && pull.baseRef === config.mainBranch && pull.headRef === config.stagingBranch) {
        throw new GateFailedError("update-branch", `${config.stagingBranch} is not updated from ${config.mainBranch} here`);
      }
      if (config?.denyWrites.includes("branches")) {
        throw new GateFailedError("deny-writes", `Branch writes from open.project are turned off for ${config.repository}`);
      }
      if (pull.headOid !== req.body.expectedHeadOid) throw new HeadMovedError();
      await g.pulls.updateBranch(pull.id, req.body.expectedHeadOid);
      return reply.code(204).send();
    },
  );

  app.put<{ Params: PullParams; Body: { state: "OPEN" | "CLOSED" } }>(
    "/api/repos/:owner/:repo/pulls/:number/state",
    { schema: { params: pullParams, body: objectOf({ state: { type: "string", enum: ["OPEN", "CLOSED"] } }, ["state"]) } },
    async (req, reply) => {
      const { owner, repo, number } = req.params;
      const g = await gw(req);
      const pull = await g.pulls.get(owner, repo, number);
      if (pull.state === "MERGED") throw new GateFailedError("open", "A merged pull request cannot be closed or reopened");
      await g.pulls.setState(pull.id, req.body.state);
      return reply.code(204).send();
    },
  );

  /**
   * The merge flow of DESIGN.md 5.6: read the detail (with every changed file, at most 3,000), refuse a moved
   * head with 409, evaluate every gate with the version facts, refuse with 422 and the first failing gate,
   * and only then call mergePullRequest with expectedHeadOid. Merges never run from automation.
   */
  app.post<{ Params: PullParams; Body: { method: MergeMethod; expectedHeadOid: string; confirm?: string } & Confirmable }>(
    "/api/repos/:owner/:repo/pulls/:number/merge",
    {
      schema: {
        params: pullParams,
        body: objectOf(
          {
            method: { type: "string", enum: ["MERGE", "SQUASH", "REBASE"] },
            expectedHeadOid: fragments.hex40,
            confirm: { type: "string", maxLength: 40 },
            visibilityConfirm,
          },
          ["method", "expectedHeadOid"],
        ),
      },
    },
    async (req) => {
      const { owner, repo, number } = req.params;
      const { method, expectedHeadOid, confirm } = req.body;
      const g = await gw(req);
      const [pull, info, login] = await Promise.all([g.pulls.get(owner, repo, number), g.repos.getRepo(owner, repo), loginOf(req)]);
      const config = canonicalGateConfig(gates, owner, repo, nameWithOwnerOfPullUrl(pull.url), info.nameWithOwner);
      if (!config) throw new GateFailedError("config", NO_CONFIG);
      assertReleaseSource(config, pull);
      const release = pull.baseRef === config.mainBranch;
      if (release && !confirm) throw badRequest(`Type the version to confirm a merge into ${config.mainBranch}`);
      requireVisibilityConfirm(info, req.body.visibilityConfirm);
      if (pull.headOid !== expectedHeadOid) throw new HeadMovedError();

      const facts = await gateFacts(g, config, owner, repo, pull, login);
      const result = evaluateGates({ ...facts, method, confirm: release ? (confirm ?? null) : null });
      const failed = result.gates.find((gate) => !gate.passed);
      if (failed) throw new GateFailedError(failed.id, failed.message);

      // A head that moved inside GitHub raises core's HeadMovedError, which shared.ts maps to 409.
      const merged = await g.pulls.merge(pull.id, { method, expectedHeadOid });
      return { merged: true, mergedAt: merged.mergedAt };
    },
  );
}
