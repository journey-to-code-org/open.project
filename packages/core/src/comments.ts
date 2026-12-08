import { COMMENT_BY_ID } from "./comments-queries";
import { nullIfNotFound } from "./graphql";
import type { GraphQLFn } from "./types";

/** An issue or discussion comment's text and link, as the caller sees it. */
export interface CommentText {
  body: string;
  url: string;
}

export class CommentGateway {
  constructor(private readonly gql: GraphQLFn) {}

  /** The comment, or null when the caller cannot read it or the node is not an issue or discussion comment. */
  async get(nodeId: string): Promise<CommentText | null> {
    const data = await nullIfNotFound(() => this.gql<{ node: { __typename?: string; body?: string; url?: string } | null }>(COMMENT_BY_ID, { id: nodeId }));
    const n = data?.node;
    if (!n || (n.__typename !== "IssueComment" && n.__typename !== "DiscussionComment") || typeof n.body !== "string" || typeof n.url !== "string") return null;
    return { body: n.body, url: n.url };
  }
}
