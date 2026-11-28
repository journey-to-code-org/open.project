import type { DomainEvent, SubjectType } from "./events";

type Json = Record<string, any>;

const SUBJECTS: Record<string, { subject: SubjectType; key: string }> = {
  projects_v2_item: { subject: "project_item", key: "projects_v2_item" },
  issues: { subject: "issue", key: "issue" },
  pull_request: { subject: "pull_request", key: "pull_request" },
  pull_request_review: { subject: "pull_request_review", key: "review" },
  discussion: { subject: "discussion", key: "discussion" },
  discussion_comment: { subject: "discussion_comment", key: "comment" },
};

/** Webhook event names we act on. Subscribe the GitHub App to exactly these. */
export const HANDLED_EVENTS = Object.keys(SUBJECTS);

/**
 * Turn a raw GitHub webhook into a DomainEvent, or null if we don't handle it.
 * Pure: no I/O, so it is trivially testable against recorded payloads.
 */
export function normalizeWebhook(eventName: string, deliveryId: string, payload: Json): DomainEvent | null {
  const spec = SUBJECTS[eventName];
  if (!spec || typeof payload !== "object" || payload === null) return null;
  const obj: Json | undefined = payload[spec.key];
  if (!obj) return null;

  const action = String(payload.action ?? "unknown");
  const repo: Json | undefined = payload.repository;
  const sender: Json | undefined = payload.sender;

  // discussion_comment's comment has no title; borrow the discussion's.
  const titleSource: Json = spec.subject === "discussion_comment" ? (payload.discussion ?? {}) : spec.subject === "pull_request_review" ? (payload.pull_request ?? {}) : obj;

  return {
    deliveryId,
    kind: `${spec.subject}.${action}`,
    subject: spec.subject,
    action,
    installationId: typeof payload.installation?.id === "number" ? payload.installation.id : null,
    owner: payload.organization?.login ?? repo?.owner?.login ?? null,
    actor: sender ? { login: String(sender.login), isBot: sender.type === "Bot" } : null,
    nodeId: obj.node_id ?? null,
    projectNodeId: spec.subject === "project_item" ? (obj.project_node_id ?? null) : null,
    contentNodeId: spec.subject === "project_item" ? (obj.content_node_id ?? null) : null,
    repository: repo?.full_name ?? null,
    title: typeof titleSource.title === "string" ? titleSource.title : null,
    url: obj.html_url ?? null,
    number: typeof titleSource.number === "number" ? titleSource.number : null,
  };
}
