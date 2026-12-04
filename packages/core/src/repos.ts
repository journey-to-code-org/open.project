// RepoGateway: repository facts, labels, milestones, org members, files, refs, checks and deployments (DESIGN.md 3.1, 4.1).
import {
  ASSIGNABLE_USERS,
  BRANCH_CHECKS,
  COMPARE_REFS,
  CREATE_LABEL,
  DELETE_LABEL,
  GET_LABEL,
  LIST_DEPLOYMENTS,
  LIST_LABELS,
  LIST_MILESTONES,
  RELEASE_BY_ID,
  LIST_REPOS,
  ORG_MEMBERS,
  READ_FILE,
  READ_INTAKE_TEMPLATES,
  REF_OID,
  REPO_INFO,
  REPO_LABEL_ID,
  UPDATE_LABEL,
} from "./repos-queries";
import { pageAll, type PageInfoLike } from "./graphql";
import { GitHubRequestError, type RestFn, type RestResponse } from "./rest";
import { NotFoundError, type Actor, type CheckItem, type CheckSummary, type GraphQLFn } from "./types";

export interface RepoInfo {
  id: string;
  owner: string;
  name: string;
  nameWithOwner: string;
  visibility: "PUBLIC" | "PRIVATE" | "INTERNAL";
  defaultBranch: string | null;
  archived: boolean;
  viewerPermission: string | null;
  hasDiscussionsEnabled: boolean;
  /** hasIssuesEnabled gates the issue views (DESIGN.md D13). */
  hasIssuesEnabled: boolean;
}

export interface Label {
  id: string;
  name: string;
  color: string;
  description: string | null;
}

/** dueOn is a DateTime (schema:17296). openIssues is openIssueCount (schema:17334), closedIssues is closedIssueCount (schema:17279). */
/** A release as the Discord notice needs it (D45). No body: release notes are not copied anywhere. */
export interface ReleaseInfo {
  id: string;
  name: string | null;
  tagName: string;
  url: string;
  isDraft: boolean;
  isPrerelease: boolean;
  isLatest: boolean;
  publishedAt: string | null;
  repositoryId: string;
}

export interface MilestoneInfo {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  dueOn: string | null;
  description: string | null;
  openIssues: number;
  closedIssues: number;
}

/** From latestStatus { state environmentUrl }; a Deployment has no state field (schema:7780, 8168, 8159). */
export interface DeploymentInfo {
  environment: string;
  state: string;
  createdAt: string;
  url: string | null;
}

// ---- raw GraphQL shapes (only what we read) ----
interface RawRepo {
  id: string;
  name: string;
  nameWithOwner: string;
  owner: { login: string };
  visibility: RepoInfo["visibility"];
  isArchived: boolean;
  viewerPermission: string | null;
  hasDiscussionsEnabled: boolean;
  hasIssuesEnabled: boolean;
  defaultBranchRef: { name: string } | null;
}

interface RawLabel {
  id: string;
  name: string;
  color: string;
  description: string | null;
}

interface RawMilestone {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  dueOn: string | null;
  description: string | null;
  openIssueCount: number;
  closedIssueCount: number;
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

/** Commit-or-tag target of a ref. Only commits carry a status rollup. */
type RawCheckRollup = {
  oid?: string;
  statusCheckRollup: {
    contexts: {
      nodes: (
        | { __typename: "CheckRun"; name: string; conclusion: string | null; url: string; checkSuite: { app: { databaseId: number | null } | null } }
        | { __typename: "StatusContext"; context: string; state: string; targetUrl: string | null }
        | null
      )[];
    };
  } | null;
} | null;

/** Pages until `max` nodes are collected or the connection ends. Null nodes are skipped. */
async function collectPages<T>(
  fetchPage: (after: string | null) => Promise<{ nodes: (T | null)[]; page: PageInfo }>,
  max: number,
): Promise<T[]> {
  const out: T[] = [];
  let after: string | null = null;
  do {
    const { nodes, page } = await fetchPage(after);
    for (const node of nodes) {
      if (node) out.push(node);
      if (out.length >= max) return out.slice(0, max);
    }
    after = page.hasNextPage ? page.endCursor : null;
  } while (after);
  return out;
}

/** Drops keys whose value is undefined. Null is kept, because it clears a field in GitHub's input. */
function compact<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function toRepoInfo(r: RawRepo): RepoInfo {
  return {
    id: r.id,
    owner: r.owner.login,
    name: r.name,
    nameWithOwner: r.nameWithOwner,
    visibility: r.visibility,
    defaultBranch: r.defaultBranchRef?.name ?? null,
    archived: r.isArchived,
    viewerPermission: r.viewerPermission ?? null,
    hasDiscussionsEnabled: r.hasDiscussionsEnabled,
    hasIssuesEnabled: r.hasIssuesEnabled,
  };
}

function toLabel(r: RawLabel): Label {
  return { id: r.id, name: r.name, color: r.color, description: r.description ?? null };
}

function toMilestone(r: RawMilestone): MilestoneInfo {
  return {
    id: r.id,
    number: r.number,
    title: r.title,
    state: r.state,
    dueOn: r.dueOn ?? null,
    description: r.description ?? null,
    openIssues: r.openIssueCount,
    closedIssues: r.closedIssueCount,
  };
}

/** REST milestone shape. node_id is the GraphQL node id that issues take as milestoneId. */
interface RestMilestone {
  node_id: string;
  number: number;
  title: string;
  state: "open" | "closed";
  due_on: string | null;
  description: string | null;
  open_issues: number;
  closed_issues: number;
}

function fromRestMilestone(r: RestMilestone): MilestoneInfo {
  return {
    id: r.node_id,
    number: r.number,
    title: r.title,
    state: r.state === "closed" ? "CLOSED" : "OPEN",
    dueOn: r.due_on ?? null,
    description: r.description ?? null,
    openIssues: r.open_issues,
    closedIssues: r.closed_issues,
  };
}

/** Dates are sent as midnight UTC (DESIGN.md D10). Clearing with null is VERIFY (LV). */
function dueOnToIso(dueOn: string | null | undefined): string | null | undefined {
  if (dueOn === undefined || dueOn === null) return dueOn;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueOn)) throw new Error("dueOn must be a YYYY-MM-DD date");
  return `${dueOn}T00:00:00Z`;
}

function requireRest(rest: RestFn | undefined, what: string): RestFn {
  if (!rest) throw new Error(`${what} needs REST access, which this gateway was built without`);
  return rest;
}

function assertOk<T>(res: RestResponse<T>, what: string): T {
  if (res.status >= 300) throw new GitHubRequestError(res.status, `GitHub refused to ${what} (HTTP ${res.status})`);
  return res.data;
}

/** GitHub check conclusions to the three gate states (types.ts CheckState; schema:2566-2595). */
function checkRunState(conclusion: string | null): CheckItem["state"] {
  if (!conclusion) return "PENDING"; // no conclusion yet (status is QUEUED, IN_PROGRESS, etc.)
  switch (conclusion) {
    case "SUCCESS":
    case "SKIPPED":
      return "SUCCESS";
    // NEUTRAL is mapped to FAILURE to stay default-deny for gates (DESIGN.md 4.1, VERIFY). Not tested live.
    default:
      return "FAILURE";
  }
}

function statusContextState(state: string): CheckItem["state"] {
  if (state === "SUCCESS") return "SUCCESS";
  if (state === "PENDING" || state === "EXPECTED") return "PENDING";
  return "FAILURE"; // ERROR, FAILURE
}

/** readIntakeTemplates returns at most this many issue forms, and skips any file longer than the character cap. */
const INTAKE_TEMPLATE_LIMIT = 25;
const INTAKE_TEMPLATE_MAX_CHARS = 65536;

export class RepoGateway {
  constructor(
    private readonly gql: GraphQLFn,
    private readonly rest?: RestFn,
  ) {}

  async getRepo(owner: string, name: string): Promise<RepoInfo> {
    const data = await this.gql<{ repository: RawRepo | null }>(REPO_INFO, { owner, name });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    return toRepoInfo(data.repository);
  }

  /** pageAll-style paging, up to 2,000 repositories (R, critic 3 item 28). */
  async listRepos(owner: string): Promise<RepoInfo[]> {
    const raw = await collectPages<RawRepo>(async (after) => {
      const data = await this.gql<{ repositoryOwner: { repositories: { nodes: (RawRepo | null)[]; pageInfo: PageInfo } } | null }>(
        LIST_REPOS,
        { owner, after },
      );
      if (!data.repositoryOwner) throw new NotFoundError(`Owner ${owner}`);
      const conn = data.repositoryOwner.repositories;
      return { nodes: conn.nodes, page: conn.pageInfo };
    }, 2000);
    return raw.map(toRepoInfo);
  }

  /** Labels by name, up to `max` (default 100), following the cursor in pages of up to 100. */
  async listLabels(repoId: string, max = 100): Promise<Label[]> {
    const first = Math.min(Math.max(max, 1), 100);
    const raw = await collectPages<RawLabel>(async (after) => {
      const data = await this.gql<{ node: { labels?: { nodes: (RawLabel | null)[]; pageInfo?: PageInfo } } | null }>(LIST_LABELS, {
        repoId,
        first,
        after,
      });
      if (!data.node?.labels) throw new NotFoundError(`Repository ${repoId}`);
      return { nodes: data.node.labels.nodes, page: data.node.labels.pageInfo ?? { hasNextPage: false, endCursor: null } };
    }, max);
    return raw.map(toLabel);
  }

  /**
   * The node id of the repository's label with exactly this name, or null when it has none. Intake looks up each label a
   * form names this way, so no label list is read and no list can be truncated (listLabels refuses a partial list).
   */
  async findLabelId(owner: string, name: string, label: string): Promise<string | null> {
    const data = await this.gql<{ repository: { label: { id: string } | null } | null }>(REPO_LABEL_ID, { owner, name, label });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    return data.repository.label?.id ?? null;
  }

  /** One label by node id, with its repository's node id. Null when it is not a label or the caller can't see it. */
  async getLabel(labelId: string): Promise<(Label & { repositoryId: string; repository: string }) | null> {
    const data = await this.gql<{ node: (RawLabel & { repository?: { id: string; nameWithOwner: string } }) | null }>(GET_LABEL, { id: labelId });
    const node = data.node;
    // A node that is not a label comes back as an empty object.
    if (!node?.id || !node.repository) return null;
    return { ...toLabel(node), repositoryId: node.repository.id, repository: node.repository.nameWithOwner };
  }

  async createLabel(repoId: string, input: { name: string; color: string; description?: string }): Promise<Label> {
    const data = await this.gql<{ createLabel: { label: RawLabel } }>(CREATE_LABEL, {
      input: compact({ repositoryId: repoId, name: input.name, color: input.color, description: input.description }),
    });
    return toLabel(data.createLabel.label);
  }

  async updateLabel(labelId: string, input: { name?: string; color?: string; description?: string }): Promise<void> {
    await this.gql(UPDATE_LABEL, { input: compact({ id: labelId, name: input.name, color: input.color, description: input.description }) });
  }

  async deleteLabel(labelId: string): Promise<void> {
    await this.gql(DELETE_LABEL, { input: { id: labelId } });
  }

  /**
   * Milestones, newest first as GitHub orders them, up to `max` (default 50). Pages of 100 are followed until `max`, so
   * a repository with more than 100 milestones is read past the first page.
   */
  async listMilestones(owner: string, name: string, state: "OPEN" | "CLOSED" | "ALL", max = 50): Promise<MilestoneInfo[]> {
    const states = state === "ALL" ? null : [state];
    const raw = await pageAll<RawMilestone | null>(async (after) => {
      const data = await this.gql<{ repository: { milestones: { nodes: (RawMilestone | null)[]; pageInfo: PageInfoLike } } | null }>(LIST_MILESTONES, {
        owner,
        name,
        states,
        first: Math.min(100, max),
        after,
      });
      if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
      return data.repository.milestones;
    }, max);
    return raw.filter((m): m is RawMilestone => m !== null).map(toMilestone);
  }

  /** A release by node id (D45), or null when it is not a release this identity can read. */
  async getReleaseByNodeId(id: string): Promise<ReleaseInfo | null> {
    const data = await this.gql<{ node: (Omit<ReleaseInfo, "repositoryId"> & { repository: { id: string } }) | Record<string, never> | null }>(RELEASE_BY_ID, { id });
    const n = data.node;
    if (!n || !("tagName" in n)) return null;
    return {
      id: n.id,
      name: n.name ?? null,
      tagName: n.tagName,
      url: n.url,
      isDraft: n.isDraft,
      isPrerelease: n.isPrerelease,
      isLatest: n.isLatest,
      publishedAt: n.publishedAt ?? null,
      repositoryId: n.repository.id,
    };
  }

  /** REST (no GraphQL milestone mutation exists; DESIGN.md D15). */
  async createMilestone(owner: string, name: string, input: { title: string; description?: string; dueOn?: string }): Promise<MilestoneInfo> {
    const rest = requireRest(this.rest, "createMilestone");
    const res = await rest<RestMilestone>(
      "POST /repos/{owner}/{repo}/milestones",
      compact({ owner, repo: name, title: input.title, description: input.description, due_on: dueOnToIso(input.dueOn) }),
    );
    return fromRestMilestone(assertOk(res, "create the milestone"));
  }

  /** REST. `dueOn: null` clears the date (VERIFY). `state` is the REST lowercase form. */
  async updateMilestone(
    owner: string,
    name: string,
    number: number,
    input: { title?: string; description?: string; dueOn?: string | null; state?: "open" | "closed" },
  ): Promise<void> {
    const rest = requireRest(this.rest, "updateMilestone");
    const res = await rest(
      "PATCH /repos/{owner}/{repo}/milestones/{milestone_number}",
      compact({
        owner,
        repo: name,
        milestone_number: number,
        title: input.title,
        description: input.description,
        due_on: dueOnToIso(input.dueOn),
        state: input.state,
      }),
    );
    assertOk(res, "update the milestone");
  }

  /** REST. */
  async deleteMilestone(owner: string, name: string, number: number): Promise<void> {
    const rest = requireRest(this.rest, "deleteMilestone");
    const res = await rest("DELETE /repos/{owner}/{repo}/milestones/{milestone_number}", {
      owner,
      repo: name,
      milestone_number: number,
    });
    assertOk(res, "delete the milestone");
  }

  /**
   * Organisation members, up to `first` (default 300, three pages). membersWithRole has no query argument
   * (schema:22072-22086), so callers filter the list (R, critic 1 A7).
   */
  async orgMembers(owner: string, first = 300): Promise<Actor[]> {
    const raw = await collectPages<{ id: string; login: string }>(async (after) => {
      const data = await this.gql<{
        organization: { membersWithRole: { nodes: ({ id: string; login: string } | null)[]; pageInfo: PageInfo } } | null;
      }>(ORG_MEMBERS, { owner, first: 100, after });
      if (!data.organization) throw new NotFoundError(`Organization ${owner}`);
      return { nodes: data.organization.membersWithRole.nodes, page: data.organization.membersWithRole.pageInfo };
    }, first);
    return raw.map((m) => ({ id: m.id, login: m.login }));
  }

  /** Repository assignable users, searchable by `query` (schema:33248). Used for issue suggestions (DESIGN.md D17). */
  async assignableUsers(owner: string, name: string, query?: string, first = 20): Promise<Actor[]> {
    const data = await this.gql<{ repository: { assignableUsers: { nodes: ({ id: string; login: string } | null)[] } } | null }>(
      ASSIGNABLE_USERS,
      { owner, name, query: query ?? null, first },
    );
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    return data.repository.assignableUsers.nodes
      .filter((u): u is { id: string; login: string } => u !== null)
      .map((u) => ({ id: u.id, login: u.login }));
  }

  /**
   * Text of a file at a ref, or null when the file is missing, binary, or too large for GitHub to return whole
   * (Blob.isTruncated): partial text would give wrong facts, and callers treat null as "could not read".
   * `ref` may not contain a colon.
   */
  async readFile(owner: string, name: string, ref: string, path: string): Promise<string | null> {
    if (ref.includes(":")) throw new Error("A ref cannot contain ':'");
    const data = await this.gql<{
      repository: { object: { __typename: string; isBinary?: boolean | null; isTruncated?: boolean; text?: string | null } | null } | null;
    }>(READ_FILE, { owner, name, expression: `${ref}:${path}` });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    const obj = data.repository.object;
    if (!obj || obj.__typename !== "Blob" || obj.isBinary || obj.isTruncated === true) return null;
    return obj.text ?? null;
  }

  /**
   * Issue forms: the .yml and .yaml files in the default branch's .github/ISSUE_TEMPLATE, except config.yml. Binary,
   * truncated and longer-than-65,536-character files are skipped, and at most 25 are returned, in the order GitHub lists
   * them. A missing directory returns []. Read access only.
   */
  async readIntakeTemplates(owner: string, name: string): Promise<{ slug: string; text: string }[]> {
    type RawEntry = {
      name: string;
      object: { __typename: string; isBinary?: boolean | null; isTruncated?: boolean; text?: string | null } | null;
    } | null;
    const data = await this.gql<{
      repository: { object: { __typename: string; entries?: RawEntry[] | null } | null } | null;
    }>(READ_INTAKE_TEMPLATES, { owner, name });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    const dir = data.repository.object;
    if (dir?.__typename !== "Tree") return [];
    const templates: { slug: string; text: string }[] = [];
    for (const entry of dir.entries ?? []) {
      if (templates.length >= INTAKE_TEMPLATE_LIMIT) break;
      const match = /^(.+)\.ya?ml$/.exec(entry?.name ?? "");
      if (!match || entry?.name === "config.yml") continue;
      const blob = entry?.object;
      if (blob?.__typename !== "Blob" || blob.isBinary || blob.isTruncated || typeof blob.text !== "string") continue;
      if (blob.text.length > INTAKE_TEMPLATE_MAX_CHARS) continue;
      templates.push({ slug: match[1] ?? "", text: blob.text });
    }
    return templates;
  }

  /** The commit oid a qualified ref points at, or null when the ref does not exist. */
  async refOid(owner: string, name: string, qualifiedRef: string): Promise<string | null> {
    const data = await this.gql<{ repository: { ref: { target: { oid: string } | null } | null } | null }>(REF_OID, {
      owner,
      name,
      ref: qualifiedRef,
    });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    return data.repository.ref?.target?.oid ?? null;
  }

  /**
   * Ref.compare (VERIFIED): `head` relative to `base`, so aheadBy counts commits on head that base lacks.
   * Short branch names are passed to ref(qualifiedName:) unchanged; that they resolve is VERIFY (live).
   */
  async compare(owner: string, name: string, base: string, head: string): Promise<{ aheadBy: number; behindBy: number }> {
    const data = await this.gql<{
      repository: { ref: { compare: { aheadBy: number; behindBy: number } | null } | null } | null;
    }>(COMPARE_REFS, { owner, name, base, head });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    if (!data.repository.ref) throw new NotFoundError(`Ref ${base}`);
    const cmp = data.repository.ref.compare;
    if (!cmp) throw new NotFoundError(`Ref ${head}`);
    return { aheadBy: cmp.aheadBy, behindBy: cmp.behindBy };
  }

  /** Check runs and commit statuses at a ref's head. A missing ref yields no head and no checks. */
  async branchChecks(owner: string, name: string, qualifiedRef: string): Promise<CheckSummary> {
    const data = await this.gql<{ repository: { ref: { target: RawCheckRollup } | null } | null }>(BRANCH_CHECKS, {
      owner,
      name,
      ref: qualifiedRef,
    });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    const commit = data.repository.ref?.target;
    if (!commit || !commit.oid) return { headOid: null, checks: [] };
    const nodes = commit.statusCheckRollup?.contexts.nodes ?? [];
    const checks: CheckItem[] = [];
    for (const n of nodes) {
      if (!n) continue;
      if (n.__typename === "CheckRun") {
        checks.push({
          name: n.name,
          kind: "CHECK_RUN",
          state: checkRunState(n.conclusion),
          url: n.url ?? null,
          appId: n.checkSuite.app?.databaseId ?? null,
        });
      } else if (n.__typename === "StatusContext") {
        checks.push({
          name: n.context,
          kind: "STATUS",
          state: statusContextState(n.state),
          url: n.targetUrl ?? null,
          appId: null,
        });
      }
    }
    return { headOid: commit.oid, checks };
  }

  /** Repository deployments, newest first. The state comes from the latest status (schema:7780). */
  async deployments(owner: string, name: string, first = 20): Promise<DeploymentInfo[]> {
    type RawDeployment = {
      environment: string | null;
      createdAt: string;
      latestStatus: { state: string; environmentUrl: string | null } | null;
    };
    const data = await this.gql<{ repository: { deployments: { nodes: (RawDeployment | null)[] } } | null }>(LIST_DEPLOYMENTS, {
      owner,
      name,
      first,
    });
    if (!data.repository) throw new NotFoundError(`Repository ${owner}/${name}`);
    return data.repository.deployments.nodes
      .filter((d): d is RawDeployment => d !== null)
      .map((d) => ({
        environment: d.environment ?? "",
        state: d.latestStatus?.state ?? "NO_STATUS",
        createdAt: d.createdAt,
        url: d.latestStatus?.environmentUrl ?? null,
      }));
  }
}
