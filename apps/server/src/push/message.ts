import type { NotificationSubject } from "@open-project/core";
import type { PushCategory } from "@open-project/store";

/** What a browser shows. `url` is a page of open.project, never GitHub's own URL. */
export interface PushMessage {
  title: string;
  body: string;
  url: string;
  /** Same tag, same notification: a second review request for the same pull request replaces the first. */
  tag: string;
}

/** The kind of notification a job event is, from its kind, or null when it is not one. */
export function categoryOf(kind: string): PushCategory | null {
  if (kind === "pull_request.review_requested") return "review_requested";
  if (kind === "issue.assigned" || kind === "pull_request.assigned") return "assigned";
  if (kind === "discussion_comment.created" || kind === "pull_request_review_comment.created") return "mentioned";
  return null;
}

const TITLES: Record<PushCategory, string> = {
  review_requested: "Review requested",
  assigned: "Assigned to you",
  mentioned: "You were mentioned",
};

/**
 * The notification for one person (ADR 0015). The item's title is shown only for a public repository, so a private
 * title never reaches a lock screen or a push service; the repository and number always are. Who did it is not named
 * (decision D8).
 */
export function pushMessage(category: PushCategory, s: NotificationSubject, publicUrl: string): PushMessage {
  const [owner, repo] = s.repository.split("/");
  const route = s.kind === "issue" ? "issues" : s.kind === "pull_request" ? "pulls" : "discussions";
  const ref = `${s.repository}#${s.number}`;
  const noun = s.kind === "issue" ? "issue" : s.kind === "pull_request" ? "pull request" : "discussion";
  return {
    title: TITLES[category],
    body: s.public ? `${ref}: ${clip(s.title, 120)}` : `${ref} (${noun})`,
    url: `${publicUrl.replace(/\/$/, "")}/#/${route}/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(repo ?? "")}/${s.number}`,
    tag: `${category}:${ref}`,
  };
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
