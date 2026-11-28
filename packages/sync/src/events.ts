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
