import { describe, expect, it } from "vitest";
import { ApiError } from "../../api/client";
import { discussionListQuery } from "../../api/discussions";
import {
  answeredFilter,
  canMarkAnswer,
  convertAvailability,
  defaultConvertBody,
  errorText,
  isDiscussionsDisabled,
  pollRows,
  refreshesDiscussions,
  voteBlockReason,
  voteCountText,
  voteNeedsConfirm,
} from "./view-model";

const repo = { hasDiscussionsEnabled: true, hasIssuesEnabled: true, archived: false };

describe("pollRows", () => {
  it("has no division by zero when nobody has voted", () => {
    const rows = pollRows({ totalVotes: 0, options: [{ id: "a", text: "A", votes: 0, viewerHasVoted: false }, { id: "b", text: "B", votes: 0, viewerHasVoted: false }] });
    expect(rows.map((r) => r.percent)).toEqual([0, 0]);
    expect(rows.every((r) => Number.isFinite(r.percent))).toBe(true);
    expect(rows.some((r) => r.isLeading)).toBe(false);
  });

  it("gives whole percentages and marks the leader", () => {
    const rows = pollRows({
      totalVotes: 3,
      options: [
        { id: "a", text: "A", votes: 2, viewerHasVoted: false },
        { id: "b", text: "B", votes: 1, viewerHasVoted: false },
        { id: "c", text: "C", votes: 0, viewerHasVoted: false },
      ],
    });
    expect(rows.map((r) => r.percent)).toEqual([67, 33, 0]);
    expect(rows.map((r) => r.isLeading)).toEqual([true, false, false]);
  });

  it("caps a stale count above the total at 100", () => {
    expect(pollRows({ totalVotes: 1, options: [{ id: "a", text: "A", votes: 3, viewerHasVoted: false }] })[0]?.percent).toBe(100);
  });

  it("marks the viewer's vote when the option carries viewerHasVoted", () => {
    const options = [
      { id: "a", text: "A", votes: 1, viewerHasVoted: true },
      { id: "b", text: "B", votes: 0, viewerHasVoted: false },
    ];
    expect(pollRows({ totalVotes: 1, options }).map((r) => r.isViewerChoice)).toEqual([true, false]);
  });
});

describe("voting rules", () => {
  it("blocks the vote when GitHub says the viewer cannot vote, or has voted", () => {
    expect(voteBlockReason({ viewerCanVote: true, viewerHasVoted: false })).toBeNull();
    expect(voteBlockReason({ viewerCanVote: false, viewerHasVoted: false })).toMatch(/cannot vote/);
    expect(voteBlockReason({ viewerCanVote: false, viewerHasVoted: true })).toMatch(/have voted/);
  });

  it("confirms only on a public repository", () => {
    expect(voteNeedsConfirm("PUBLIC")).toBe(true);
    expect(voteNeedsConfirm("PRIVATE")).toBe(false);
    expect(voteNeedsConfirm("INTERNAL")).toBe(false);
    expect(voteNeedsConfirm(null)).toBe(false);
  });

  it("counts votes in words", () => {
    expect(voteCountText(1)).toBe("1 vote");
    expect(voteCountText(0)).toBe("0 votes");
  });
});

describe("convertAvailability", () => {
  const issue = { id: "I", number: 4, title: "t", url: "u", state: "OPEN" as const };

  it("shows the existing issue and never offers a second conversion", () => {
    expect(convertAvailability({ conversion: { issue } }, repo)).toEqual({ kind: "converted", issue });
    expect(convertAvailability({ conversion: { issue: null } }, repo)).toEqual({ kind: "converted", issue: null });
    expect(convertAvailability({ conversion: { issue } }, { ...repo, hasIssuesEnabled: false }).kind).toBe("converted");
  });

  it("is available on a repository with Discussions and Issues on", () => {
    expect(convertAvailability({ conversion: null }, repo)).toEqual({ kind: "available" });
  });

  it("is unavailable while loading, with Issues or Discussions off, or when archived", () => {
    expect(convertAvailability({ conversion: null }, null).kind).toBe("unavailable");
    expect(convertAvailability({ conversion: null }, { ...repo, hasIssuesEnabled: false })).toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/Issues/) });
    expect(convertAvailability({ conversion: null }, { ...repo, hasDiscussionsEnabled: false })).toMatchObject({ reason: expect.stringMatching(/Discussions/) });
    expect(convertAvailability({ conversion: null }, { ...repo, archived: true })).toMatchObject({ reason: expect.stringMatching(/archived/) });
  });
});

describe("answers and prefill", () => {
  it("marks answers only in answerable categories, on comments that are not the answer", () => {
    const answerable = { category: { id: "c", name: "Q&A", emoji: "", isAnswerable: true } };
    const general = { category: { id: "g", name: "General", emoji: "", isAnswerable: false } };
    expect(canMarkAnswer(answerable, { id: "1", isAnswer: false })).toBe(true);
    expect(canMarkAnswer(answerable, { id: "1", isAnswer: true })).toBe(false);
    expect(canMarkAnswer(general, { id: "1", isAnswer: false })).toBe(false);
  });

  it("prefills the issue body with the discussion link", () => {
    expect(defaultConvertBody({ body: "Hello", url: "https://github.com/a/b/discussions/1" })).toBe(
      "Hello\n\n---\nConverted from discussion https://github.com/a/b/discussions/1",
    );
  });
});

describe("filters, errors and invalidations", () => {
  it("builds the list query with only the set filters", () => {
    expect(discussionListQuery({})).toBe("");
    expect(discussionListQuery({ state: "open" })).toBe("");
    expect(discussionListQuery({ state: "all", answered: false, categoryId: "DIC_1", cursor: "a=b" })).toBe(
      "?categoryId=DIC_1&answered=false&state=all&cursor=a%3Db",
    );
    expect(answeredFilter("any")).toBeUndefined();
    expect(answeredFilter("answered")).toBe(true);
    expect(answeredFilter("unanswered")).toBe(false);
  });

  it("recognises the disabled 409 and no other error", () => {
    expect(isDiscussionsDisabled(new ApiError(409, "Discussions are not enabled on this repository"))).toBe(true);
    expect(isDiscussionsDisabled(new ApiError(409, "This discussion is already being converted"))).toBe(false);
    expect(isDiscussionsDisabled(new ApiError(404, "Discussions are not enabled on this repository"))).toBe(false);
    expect(isDiscussionsDisabled(new Error("Discussions are not enabled"))).toBe(false);
  });

  it("words errors for people", () => {
    expect(errorText(new ApiError(401, "x", { reauth: true }))).toMatch(/Sign in/);
    expect(errorText(new ApiError(429, "x"))).toMatch(/limiting/);
    expect(errorText(new ApiError(422, "Body is too long"))).toBe("Body is too long");
  });

  it("refreshes on discussion events and reconnects only", () => {
    expect(refreshesDiscussions("discussion.answered")).toBe(true);
    expect(refreshesDiscussions("discussion_comment.created")).toBe(true);
    expect(refreshesDiscussions("reconnect")).toBe(true);
    expect(refreshesDiscussions("issues.opened")).toBe(false);
  });
});
