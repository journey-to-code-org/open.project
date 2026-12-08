// Gateway factories (DESIGN.md 2.2 and 4.1).
// createActingGateways is for interface actions (the signed-in person's token). createReadGateways is for
// background work (an installation token): every GraphQL document passes guardReadOnly, and REST is absent.
import { AccessGateway } from "./access";
import { AccountGateway } from "./account";
import { CommentGateway } from "./comments";
import { DiscussionGateway } from "./discussions";
import { ProjectGateway } from "./gateway";
import { guardReadOnly, mapGraphQLErrors } from "./graphql";
import { IssueGateway } from "./issues";
import { NotificationGateway } from "./notifications";
import { PullGateway } from "./pulls";
import { RepoGateway } from "./repos";
import type { RestFn } from "./rest";
import type { GraphQLFn } from "./types";


/** Read-only views: write methods are absent from these types (critic 3 item 24). */
export type ProjectReads = Pick<
  ProjectGateway,
  "listProjects" | "findProject" | "findProjectId" | "getProject" | "getProjectFields" | "getProjectOwner" | "getProjectSummary" | "getItem" | "isPublic" | "viewerCanUpdate"
>;
export type DiscussionReads = Pick<DiscussionGateway, "enabled" | "categories" | "list" | "get" | "getByNodeId" | "comments">;
export type RepoReads = Pick<
  RepoGateway,
  | "getRepo"
  | "listRepos"
  | "listLabels"
  | "getLabel"
  | "listMilestones"
  | "orgMembers"
  | "assignableUsers"
  | "readFile"
  | "readIntakeTemplates"
  | "findLabelId"
  | "refOid"
  | "compare"
  | "branchChecks"
  | "deployments"
>;
export type IssueReads = Pick<IssueGateway, "list" | "get" | "getByNodeId" | "comments">;
export type PullReads = Pick<PullGateway, "list" | "get" | "getByNodeId" | "files" | "findOpen" | "itemsFor">;
export type AccessReads = Pick<AccessGateway, "repositoryPermission" | "canReadRepository">;
export type NotificationReads = Pick<NotificationGateway, "subject">;
export type AccountReads = Pick<AccountGateway, "viewerAccounts">;
export type CommentReads = Pick<CommentGateway, "get">;

export interface ReadGateways {
  projects: ProjectReads;
  repos: RepoReads;
  issues: IssueReads;
  pulls: PullReads;
  discussions: DiscussionReads;
  access: AccessReads;
  /** What a notification is about, read as its recipient (ADR 0015). */
  notifications: NotificationReads;
  /** The caller's own account and organizations (the setup checklist). */
  account: AccountReads;
  /** One issue or discussion comment (tracker comment sync). */
  comments: CommentReads;
}

/** Acting gateways are bound to one user's token and carry the write methods and REST. */
export interface ActingGateways extends ReadGateways {
  projects: ProjectGateway;
  repos: RepoGateway;
  issues: IssueGateway;
  pulls: PullGateway;
  discussions: DiscussionGateway;
  access: AccessGateway;
  rest: RestFn;
}

/**
 * The gateways for one identity. `gql` is the identity's GraphQL function; GraphQL errors are mapped to
 * typed errors (mapGraphQLErrors). REST is passed to the gateways that need it.
 */
export function createActingGateways(deps: { gql: GraphQLFn; rest: RestFn }): ActingGateways {
  const gql = mapGraphQLErrors(deps.gql);
  return {
    projects: new ProjectGateway(gql),
    repos: new RepoGateway(gql, deps.rest),
    issues: new IssueGateway(gql),
    pulls: new PullGateway(gql, deps.rest),
    discussions: new DiscussionGateway(gql),
    access: new AccessGateway(gql),
    notifications: new NotificationGateway(gql),
    account: new AccountGateway(gql),
    comments: new CommentGateway(gql),
    rest: deps.rest,
  };
}

/** Every GraphQL call is wrapped by guardReadOnly. REST methods are not available (no RestFn is passed). */
export function createReadGateways(gql: GraphQLFn): ReadGateways {
  const guarded = guardReadOnly(mapGraphQLErrors(gql));
  return {
    projects: new ProjectGateway(guarded),
    repos: new RepoGateway(guarded),
    issues: new IssueGateway(guarded),
    pulls: new PullGateway(guarded),
    discussions: new DiscussionGateway(guarded),
    access: new AccessGateway(guarded),
    notifications: new NotificationGateway(guarded),
    account: new AccountGateway(guarded),
    comments: new CommentGateway(guarded),
  };
}
