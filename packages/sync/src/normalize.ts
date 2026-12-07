import type { DomainEvent, JobEvent, Subject, SubjectType } from "./events";

type Json = Record<string, any>;

const LEGACY_SUBJECTS: Record<string, { subject: SubjectType; key: string }> = {
  projects_v2_item: { subject: "project_item", key: "projects_v2_item" },
  issues: { subject: "issue", key: "issue" },
  pull_request: { subject: "pull_request", key: "pull_request" },
  pull_request_review: { subject: "pull_request_review", key: "review" },
  discussion: { subject: "discussion", key: "discussion" },
  discussion_comment: { subject: "discussion_comment", key: "comment" },
};

/**
 * Turn a raw GitHub webhook into a DomainEvent, or null if we don't handle it.
 * Legacy path (DomainEvent, carries titles for trusted sinks). Pure: no I/O.
 */
export function normalizeWebhook(eventName: string, deliveryId: string, payload: Json): DomainEvent | null {
  const spec = LEGACY_SUBJECTS[eventName];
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

// ---- Job pipeline (DESIGN.md 4.2 and 7.2) ----

/**
 * The event table from DESIGN.md 7.2: webhook name to subject and payload key. key is null when the
 * payload has no object under a matching key (status, push, sub_issues, installation_repositories).
 * Keys and fields marked VERIFY are shape guesses until a recorded redelivery confirms them.
 * The keys of this table are exactly the events the GitHub App must subscribe to; doc-events.test.ts
 * checks the list in docs/github-app-setup.md against them.
 */
export const SUBJECTS: Record<string, { subject: Subject; key: string | null }> = {
  projects_v2_item: { subject: "project_item", key: "projects_v2_item" },
  issues: { subject: "issue", key: "issue" },
  pull_request: { subject: "pull_request", key: "pull_request" },
  pull_request_review: { subject: "pull_request_review", key: "review" },
  pull_request_review_comment: { subject: "pull_request_review_comment", key: "comment" }, // VERIFY
  pull_request_review_thread: { subject: "pull_request_review_thread", key: "thread" }, // VERIFY
  discussion: { subject: "discussion", key: "discussion" },
  discussion_comment: { subject: "discussion_comment", key: "comment" },
  issue_comment: { subject: "issue_comment", key: "comment" },
  projects_v2: { subject: "projects_v2", key: "projects_v2" }, // VERIFY
  label: { subject: "label", key: "label" },
  milestone: { subject: "milestone", key: "milestone" },
  sub_issues: { subject: "sub_issue", key: null }, // VERIFY
  check_run: { subject: "check_run", key: "check_run" },
  check_suite: { subject: "check_suite", key: "check_suite" },
  status: { subject: "commit_status", key: null }, // VERIFY
  push: { subject: "push", key: null },
  release: { subject: "release", key: "release" },
  installation: { subject: "installation", key: "installation" },
  installation_repositories: { subject: "installation", key: null },
};

/** The events the App subscribes to (DESIGN.md 7.2). Object.keys of SUBJECTS, in table order. */
export const HANDLED_EVENTS: string[] = Object.keys(SUBJECTS);

/**
 * Actions the App receives but does not act on. check_run and check_suite requested and rerequested
 * need Checks write, which the App does not request (DESIGN.md 7.2; R, critic 1 B2).
 */
const DROPPED_ACTIONS: Record<string, readonly string[]> = {
  check_run: ["requested_action", "rerequested"],
  check_suite: ["requested", "rerequested"],
};

/** Events without a payload action. The job kind needs one, so these get a fixed name. */
const DEFAULT_ACTION: Record<string, string> = {
  status: "updated",
  push: "pushed",
};

/** Subjects shown in Discord (DESIGN.md 2.1, 3.9). Releases go to channels that track the repository (D45). */
const DISCORD_SUBJECTS: ReadonlySet<Subject> = new Set<Subject>(["project_item", "pull_request", "check_run", "check_suite", "release"]);

function asObject(v: unknown): Json | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** The node id of the object the event is about (DESIGN.md 7.2 payload fields). */
function nodeIdFor(eventName: string, payload: Json, obj: Json | null): string | null {
  if (eventName === "sub_issues") {
    // VERIFY: payload keys parent_issue and sub_issue (DESIGN.md 7.2). The parent is the list that changed.
    return asString(asObject(payload.parent_issue)?.node_id) ?? asString(asObject(payload.sub_issue)?.node_id);
  }
  if (eventName === "status" || eventName === "push" || eventName === "installation_repositories") return null;
  return asString(obj?.node_id);
}

/**
 * Turn a raw webhook into a JobEvent, or null when it is not handled. Pure: no I/O.
 * Titles, URLs, bodies, actor logins and repository names are never copied (DESIGN.md rule 4, D8).
 */
export function normalizeJobWebhook(eventName: string, deliveryId: string, payload: Json): JobEvent | null {
  if (!Object.prototype.hasOwnProperty.call(SUBJECTS, eventName)) return null;
  const spec = SUBJECTS[eventName];
  if (!spec || !asString(deliveryId)) return null;
  const body = asObject(payload);
  if (!body) return null;

  const action = asString(body.action) ?? DEFAULT_ACTION[eventName] ?? null;
  if (!action) return null;
  if (DROPPED_ACTIONS[eventName]?.includes(action)) return null;

  const obj = spec.key ? asObject(body[spec.key]) : null;
  if (spec.key && !obj) return null;

  const repositoryNodeId = asString(asObject(body.repository)?.node_id);
  const installation = asObject(body.installation);
  const owner =
    asString(asObject(body.organization)?.login) ??
    asString(asObject(body.repository)?.owner?.login) ??
    asString(asObject(installation?.account)?.login);

  let headSha: string | null = null;
  if (eventName === "check_run" || eventName === "check_suite") headSha = asString(obj?.head_sha);
  else if (eventName === "status") headSha = asString(body.sha);
  else if (eventName === "push") headSha = asString(body.after);

  const subject = spec.subject;
  const isProjectItem = subject === "project_item";
  // projects_v2 events describe the project itself, so its node id is the project node id.
  const projectNodeId = isProjectItem ? asString(obj?.project_node_id) : subject === "projects_v2" ? asString(obj?.node_id) : null;

  return {
    deliveryId,
    kind: `${subject}.${action}`,
    subject,
    action,
    installationId: typeof installation?.id === "number" ? installation.id : null,
    owner,
    nodeId: nodeIdFor(eventName, body, obj),
    projectNodeId,
    contentNodeId: isProjectItem ? asString(obj?.content_node_id) : parentOfComment(eventName, body),
    repositoryNodeId,
    headSha,
  };
}

/** The issue or discussion a comment event is on, so tracker links on that item are found. Null for anything else. */
function parentOfComment(eventName: string, body: Json): string | null {
  if (eventName === "issue_comment") return asString(asObject(body.issue)?.node_id);
  if (eventName === "discussion_comment") return asString(asObject(body.discussion)?.node_id);
  return null;
}

/**
 * Subjects a tracker link can follow: a linked ticket maps to a GitHub item of these kinds (ADR 0012), and comments on
 * those items reach the ticket on routes with syncComments.
 */
const TRACKER_SUBJECTS: ReadonlySet<Subject> = new Set<Subject>(["project_item", "issue", "discussion", "issue_comment", "discussion_comment"]);

/**
 * The sinks a job event is routed to (DESIGN.md 2.1, 3.2). Returns base names:
 * "live-feed" for every subject, "discord" for project_item, pull_request, check_run and check_suite,
 * "chat" for project_item, and "tracker" for project_item, issue and discussion (ADR 0012). A SinkResolver
 * turns "discord" and "chat" into one job per mapped channel ("discord:<channelId>", "chat:<id>"), turns
 * "tracker" into one job per linked ticket ("tracker:<linkId>"), and adds "workflow" when an enabled rule
 * matches (DESIGN.md 2.11). Workflow matching needs the store, so it is not decided here.
 */
export function sinksFor(e: JobEvent): string[] {
  const out = ["live-feed"];
  // "push" becomes one job per person with a device registered for this kind of notification (ADR 0015).
  if (e.notify && e.notify.userIds.length > 0) out.push("push");
  if (DISCORD_SUBJECTS.has(e.subject)) out.push("discord");
  if (e.subject === "project_item") out.push("chat");
  if (TRACKER_SUBJECTS.has(e.subject)) out.push("tracker");
  return out;
}
