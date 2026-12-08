// Who a webhook is for: the people a personal notification would go to (ADR 0015). Pure: no I/O.
// Only GitHub's numeric user ids leave this module toward the outbox, and only in sink names ("push:<id>");
// mentioned logins are turned into ids against open.project's own users and then dropped (DESIGN.md rule 4, D8).

type Json = Record<string, unknown>;

/** Why a person is notified. Each has an on/off switch in their settings. */
export type NotificationCategory = "review_requested" | "assigned" | "mentioned";

export interface NotificationTargets {
  category: NotificationCategory;
  /** GitHub user ids named in the payload (requested reviewer, assignee). */
  userIds: number[];
  /** Logins mentioned in a comment, to be resolved to known users' ids. Never stored. */
  mentionLogins: string[];
  /** The GitHub user id of whoever did it: never notified about their own action. */
  actorId: number | null;
}

const MAX_MENTIONS = 20;
const LOGIN = /(?:^|[^\w@`/.-])@([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})(?![\w-])/g;

function asObject(v: unknown): Json | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
}
function userId(v: unknown): number | null {
  const o = asObject(v);
  return o && typeof o.id === "number" && o.type !== "Bot" && o.type !== "Organization" ? o.id : null;
}

/**
 * The @logins mentioned in Markdown, skipping code (fenced blocks and inline code), email addresses and URLs. At most
 * 20, lower-cased and unique, in order.
 */
export function mentionedLogins(markdown: string): string[] {
  const text = markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/~~~[\s\S]*?(~~~|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
  const out: string[] = [];
  for (const m of text.matchAll(LOGIN)) {
    const login = m[1]!.toLowerCase();
    if (!out.includes(login)) out.push(login);
    if (out.length === MAX_MENTIONS) break;
  }
  return out;
}

/**
 * The people a webhook would notify, or null when it notifies nobody:
 * - a review request on a pull request: the requested reviewer (a person, not a team);
 * - an issue or pull request assigned: the assignee;
 * - a new issue, discussion or pull request review comment: the people it @mentions.
 */
export function notificationTargets(eventName: string, payload: Json): NotificationTargets | null {
  const action = typeof payload.action === "string" ? payload.action : null;
  const actorId = userId(payload.sender) ?? (typeof asObject(payload.sender)?.id === "number" ? (asObject(payload.sender)!.id as number) : null);
  const ids = (...vs: unknown[]) => vs.map(userId).filter((v): v is number => v !== null);

  if (eventName === "pull_request" && action === "review_requested") {
    const userIds = ids(payload.requested_reviewer);
    return userIds.length ? { category: "review_requested", userIds, mentionLogins: [], actorId } : null;
  }
  if ((eventName === "issues" || eventName === "pull_request") && action === "assigned") {
    const userIds = ids(payload.assignee);
    return userIds.length ? { category: "assigned", userIds, mentionLogins: [], actorId } : null;
  }
  if ((eventName === "discussion_comment" || eventName === "issue_comment" || eventName === "pull_request_review_comment") && action === "created") {
    const body = asObject(payload.comment)?.body;
    const mentionLogins = typeof body === "string" ? mentionedLogins(body) : [];
    return mentionLogins.length ? { category: "mentioned", userIds: [], mentionLogins, actorId } : null;
  }
  return null;
}
