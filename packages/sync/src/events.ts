/**
 * A DomainEvent is GitHub's webhook, reduced to what every interface needs to react.
 *
 * Events are *invalidations*, not state: they say "this thing changed", and each interface
 * re-reads it from GitHub with an identity allowed to see it (ADR 0004). That keeps GitHub
 * the only source of truth and stops one tenant's titles leaking to another's live feed.
 */
export type SubjectType = "project_item" | "issue" | "pull_request" | "pull_request_review" | "discussion" | "discussion_comment";

export interface DomainEvent {
  /** GitHub delivery id; the idempotency key. */
  deliveryId: string;
  /** e.g. "project_item.created", "issue.closed" */
  kind: `${SubjectType}.${string}`;
  subject: SubjectType;
  action: string;
  installationId: number | null;
  /** Login of the org or user that owns the repo/project. Used to scope live feeds. */
  owner: string | null;
  actor: { login: string; isBot: boolean } | null;
  /** Node id of the thing that changed (project item, issue, PR, discussion). */
  nodeId: string | null;
  /** Projects V2 node id, when the event concerns a project item. */
  projectNodeId: string | null;
  /** Content node id for project items (the draft/issue/PR inside the item). */
  contentNodeId: string | null;
  repository: string | null;
  /** Human-facing fields, present when GitHub includes them. Only sent to trusted sinks. */
  title: string | null;
  url: string | null;
  number: number | null;
}

/** The subset of a DomainEvent that is safe to broadcast to any signed-in user of the same owner. */
export type Invalidation = Pick<DomainEvent, "kind" | "owner" | "nodeId" | "projectNodeId" | "contentNodeId" | "repository">;

export function toInvalidation(e: DomainEvent): Invalidation {
  return {
    kind: e.kind,
    owner: e.owner,
    nodeId: e.nodeId,
    projectNodeId: e.projectNodeId,
    contentNodeId: e.contentNodeId,
    repository: e.repository,
  };
}

// ---- Job events (DESIGN.md 4.2). Ids and kind only: no titles, URLs, actor logins or repository names. ----
// Name note: the DomainEvent types above keep their names because the existing tests use them.
// The DESIGN.md names for these types are Subject and Invalidation (JobEvent-based); Invalidation
// is taken by the DomainEvent type, so the job version is JobInvalidation.

/** Subjects the job pipeline routes on (DESIGN.md 4.2). */
export type Subject =
  | "project_item"
  | "projects_v2"
  | "issue"
  | "sub_issue"
  | "pull_request"
  | "pull_request_review"
  | "pull_request_review_comment"
  | "pull_request_review_thread"
  | "discussion"
  | "discussion_comment"
  | "issue_comment"
  | "label"
  | "milestone"
  | "check_run"
  | "check_suite"
  | "commit_status"
  | "deployment_status"
  | "push"
  | "release"
  | "installation"
  /** Tracker inbound jobs (ADR 0012): written by the tracker intake, never by a GitHub webhook. */
  | "tracker";

/** What reaches sinks. Ids and kind only: no titles, URLs, actor logins or repository names (ADR 0001, map). */
export interface JobEvent {
  deliveryId: string;
  kind: string;
  subject: Subject;
  action: string;
  installationId: number | null;
  owner: string | null;
  nodeId: string | null;
  projectNodeId: string | null;
  contentNodeId: string | null;
  repositoryNodeId: string | null;
  headSha: string | null;
  /**
   * Who a personal notification would go to (ADR 0015): GitHub user ids, and why. Set by the processor for routing
   * only and removed before the outbox write; the sink learns the person from its name ("push:<id>").
   */
  notify?: { category: "review_requested" | "assigned" | "mentioned"; userIds: number[] };
}

export type JobInvalidation = Pick<JobEvent, "kind" | "nodeId" | "projectNodeId" | "repositoryNodeId">;

/**
 * What a live-feed subscriber may receive (DESIGN.md 2.3, D10). project_item events carry nodeId null,
 * so a project subscriber cannot learn the node id of an item it may not be able to read.
 * Never carries owner, headSha, titles or actor data.
 */
export function toJobInvalidation(e: JobEvent): JobInvalidation {
  return {
    kind: e.kind,
    nodeId: e.subject === "project_item" ? null : e.nodeId,
    projectNodeId: e.projectNodeId,
    repositoryNodeId: e.repositoryNodeId,
  };
}
