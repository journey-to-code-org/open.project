import { describe, expect, it, vi } from "vitest";
import { GraphQLRequestError } from "./graphql";
import { NotificationGateway } from "./notifications";

const repo = (visibility: string) => ({ nameWithOwner: "acme/app", visibility });

describe("NotificationGateway.subject", () => {
  it("reads an issue, a pull request and a discussion", async () => {
    for (const [typename, kind] of [["Issue", "issue"], ["PullRequest", "pull_request"], ["Discussion", "discussion"]] as const) {
      const gql = vi.fn(async () => ({ node: { __typename: typename, number: 7, title: "Fix it", repository: repo("PRIVATE") } }));
      expect(await new NotificationGateway(gql as never).subject("N_1")).toEqual({ kind, repository: "acme/app", number: 7, title: "Fix it", public: false });
    }
  });

  it("resolves a comment to its discussion or pull request, and says when the repository is public", async () => {
    const discussionComment = vi.fn(async () => ({ node: { __typename: "DiscussionComment", discussion: { number: 3, title: "Idea", repository: repo("PUBLIC") } } }));
    expect(await new NotificationGateway(discussionComment as never).subject("DC_1")).toMatchObject({ kind: "discussion", number: 3, public: true });
    const reviewComment = vi.fn(async () => ({ node: { __typename: "PullRequestReviewComment", pullRequest: { number: 9, title: "PR", repository: repo("INTERNAL") } } }));
    expect(await new NotificationGateway(reviewComment as never).subject("PRRC_1")).toMatchObject({ kind: "pull_request", number: 9, public: false });
  });

  it("is null for something the caller cannot read, or another kind of node", async () => {
    expect(await new NotificationGateway((async () => ({ node: null })) as never).subject("N_x")).toBeNull();
    expect(await new NotificationGateway((async () => ({ node: { __typename: "User" } })) as never).subject("U_1")).toBeNull();
    const gql = vi.fn(async () => {
      throw new GraphQLRequestError("NOT_FOUND", "Could not resolve to a node", 200);
    });
    expect(await new NotificationGateway(gql as never).subject("N_y")).toBeNull();
  });

  it("passes other errors through, so the job retries", async () => {
    const gql = vi.fn(async () => {
      throw new GraphQLRequestError(null, "Something went wrong", 502);
    });
    await expect(new NotificationGateway(gql as never).subject("N_z")).rejects.toThrow("Something went wrong");
  });
});
