import { nullIfNotFound } from "./graphql";
import { NOTIFICATION_SUBJECT } from "./notifications-queries";
import type { GraphQLFn } from "./types";

/** The issue, pull request or discussion a notification links to, as the person it is for sees it (ADR 0015). */
export interface NotificationSubject {
  kind: "issue" | "pull_request" | "discussion";
  /** "owner/name". */
  repository: string;
  number: number;
  title: string;
  /** Repository.visibility is PUBLIC. Titles of anything else stay off the lock screen. */
  public: boolean;
}

type RawTarget = { number: number; title: string; repository: { nameWithOwner: string; visibility: string } } | null | undefined;
type RawNode = { __typename?: string; discussion?: RawTarget; pullRequest?: RawTarget } & Partial<NonNullable<RawTarget>>;

export class NotificationGateway {
  constructor(private readonly gql: GraphQLFn) {}

  /**
   * Resolves an issue, pull request, discussion, discussion comment or review comment to what the notification
   * shows. Null when the caller cannot read it or the node is some other type.
   */
  async subject(nodeId: string): Promise<NotificationSubject | null> {
    const data = await nullIfNotFound(() => this.gql<{ node: RawNode | null }>(NOTIFICATION_SUBJECT, { id: nodeId }));
    const node = data?.node;
    if (!node) return null;
    switch (node.__typename) {
      case "Issue":
        return toSubject("issue", node);
      case "PullRequest":
        return toSubject("pull_request", node);
      case "Discussion":
        return toSubject("discussion", node);
      case "DiscussionComment":
        return toSubject("discussion", node.discussion);
      case "PullRequestReviewComment":
        return toSubject("pull_request", node.pullRequest);
      default:
        return null;
    }
  }
}

function toSubject(kind: NotificationSubject["kind"], t: RawTarget | Partial<NonNullable<RawTarget>>): NotificationSubject | null {
  if (!t || typeof t.number !== "number" || typeof t.title !== "string" || !t.repository) return null;
  return { kind, repository: t.repository.nameWithOwner, number: t.number, title: t.title, public: t.repository.visibility === "PUBLIC" };
}
