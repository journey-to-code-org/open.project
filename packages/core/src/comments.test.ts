import { describe, expect, it, vi } from "vitest";
import { CommentGateway } from "./comments";

describe("CommentGateway.get", () => {
  it("reads an issue or discussion comment", async () => {
    for (const __typename of ["IssueComment", "DiscussionComment"]) {
      const gql = vi.fn(async () => ({ node: { __typename, body: "Looks good", url: "https://github.com/acme/app/issues/1#issuecomment-1" } }));
      expect(await new CommentGateway(gql as never).get("IC_1")).toEqual({ body: "Looks good", url: "https://github.com/acme/app/issues/1#issuecomment-1" });
    }
  });
  it("is null for anything else, or a comment the caller can't read", async () => {
    expect(await new CommentGateway((async () => ({ node: { __typename: "PullRequestReviewComment", body: "x", url: "u" } })) as never).get("C")).toBeNull();
    expect(await new CommentGateway((async () => ({ node: null })) as never).get("C")).toBeNull();
  });
});
