import { describe, expect, it } from "vitest";
import { DiscussionGateway } from "./discussions";
import { fakeGql } from "./testing";
import { DiscussionsDisabledError, NotFoundError } from "./types";

const category = { id: "DC_1", name: "Ideas", emoji: ":bulb:", isAnswerable: false };

const rawSummary = (number: number, overrides: Record<string, unknown> = {}) => ({
  id: `D_${number}`,
  number,
  title: `Discussion ${number}`,
  url: `https://github.com/o/r/discussions/${number}`,
  closed: false,
  isAnswered: null,
  updatedAt: "2026-11-20T10:00:00Z",
  author: { login: "mnich" },
  category,
  comments: { totalCount: 4 },
  poll: null,
  ...overrides,
});

describe("DiscussionGateway.enabled and categories", () => {
  it("reports whether discussions are enabled", async () => {
    const { fn, calls } = fakeGql({ DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: true } }] });
    expect(await new DiscussionGateway(fn).enabled("o", "r")).toBe(true);
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r" });
  });

  it("throws NotFoundError for a repository the viewer cannot read", async () => {
    const { fn } = fakeGql({ DiscussionsEnabled: [{ repository: null }] });
    await expect(new DiscussionGateway(fn).enabled("o", "r")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("lists categories when enabled", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: true } }],
      DiscussionCategories: [{ repository: { discussionCategories: { nodes: [category, null] } } }],
    });
    const categories = await new DiscussionGateway(fn).categories("o", "r");
    expect(calls.map((c) => c.op)).toEqual(["DiscussionsEnabled", "DiscussionCategories"]);
    expect(categories).toEqual([category]);
  });

  it("refuses categories with DiscussionsDisabledError and no category call when disabled", async () => {
    const { fn, calls } = fakeGql({ DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: false } }] });
    await expect(new DiscussionGateway(fn).categories("o", "r")).rejects.toBeInstanceOf(DiscussionsDisabledError);
    expect(calls.map((c) => c.op)).toEqual(["DiscussionsEnabled"]);
  });
});

describe("DiscussionGateway.list", () => {
  it("maps summaries: state from closed, answered from isAnswered, counts and hasPoll", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: true } }],
      ListDiscussions: [
        {
          repository: {
            discussions: {
              nodes: [
                rawSummary(1, { isAnswered: true, poll: { id: "P1" } }),
                rawSummary(2, { closed: true, author: null, comments: { totalCount: 0 } }),
                null,
              ],
              pageInfo: { hasNextPage: true, endCursor: "d-cur" },
            },
          },
        },
      ],
    });
    const page = await new DiscussionGateway(fn).list("o", "r", { answered: false, states: ["OPEN", "CLOSED"], categoryId: "DC_1" });
    expect(calls[1]?.vars).toEqual({
      owner: "o",
      name: "r",
      first: 25,
      after: null,
      categoryId: "DC_1",
      answered: false,
      states: ["OPEN", "CLOSED"],
    });
    expect(page.nextCursor).toBe("d-cur");
    expect(page.items.map((d) => ({ n: d.number, state: d.state, answered: d.answered, comments: d.commentCount, poll: d.hasPoll, author: d.author }))).toEqual([
      { n: 1, state: "OPEN", answered: true, comments: 4, poll: true, author: "mnich" },
      { n: 2, state: "CLOSED", answered: false, comments: 0, poll: false, author: null },
    ]);
    expect(page.items[0]?.category).toEqual(category);
  });

  it("throws DiscussionsDisabledError and does not list when discussions are off", async () => {
    const { fn, calls } = fakeGql({ DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: false } }] });
    await expect(new DiscussionGateway(fn).list("o", "r", {})).rejects.toBeInstanceOf(DiscussionsDisabledError);
    expect(calls).toHaveLength(1);
  });
});

describe("DiscussionGateway.get", () => {
  const detail = {
    ...rawSummary(3, { isAnswered: false, poll: { id: "P3" } }),
    body: "Which way?",
    poll: {
      id: "P3",
      question: "Which way?",
      totalVoteCount: 5,
      viewerHasVoted: true,
      viewerCanVote: false,
      options: {
        nodes: [
          { id: "PO1", option: "Left", totalVoteCount: 2, viewerHasVoted: false },
          { id: "PO2", option: "Right", totalVoteCount: 3, viewerHasVoted: true },
          null,
        ],
      },
    },
    comments: { totalCount: 2 },
    discussionComments: {
      nodes: [
        { id: "DC1", author: { login: "a" }, body: "Left", createdAt: "2026-11-20T10:00:00Z", url: "c1", isAnswer: true },
        { id: "DC2", author: null, body: "Right", createdAt: "2026-11-21T10:00:00Z", url: null, isAnswer: false },
      ],
    },
  };

  it("maps the body, poll options with votes, and comments with their answer flag", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: true } }],
      GetDiscussion: [{ repository: { discussion: detail } }],
    });
    const d = await new DiscussionGateway(fn).get("o", "r", 3);
    expect(calls[1]?.vars).toEqual({ owner: "o", name: "r", number: 3 });
    expect(d.body).toBe("Which way?");
    expect(d.poll).toEqual({
      id: "P3",
      question: "Which way?",
      totalVotes: 5,
      viewerHasVoted: true,
      viewerCanVote: false,
      options: [
        { id: "PO1", text: "Left", votes: 2, viewerHasVoted: false },
        { id: "PO2", text: "Right", votes: 3, viewerHasVoted: true },
      ],
    });
    expect(d.comments).toEqual([
      { id: "DC1", author: "a", body: "Left", createdAt: "2026-11-20T10:00:00Z", url: "c1", isAnswer: true, replies: [], replyCount: 0 },
      { id: "DC2", author: null, body: "Right", createdAt: "2026-11-21T10:00:00Z", url: null, isAnswer: false, replies: [], replyCount: 0 },
    ]);
    expect(d.commentCount).toBe(2);
    expect(d.commentsNextCursor).toBeNull();
  });

  it("maps each comment's replies and the cursor to the next page of comments", async () => {
    const withReplies = {
      ...detail,
      discussionComments: {
        pageInfo: { hasNextPage: true, endCursor: "dc-cur" },
        nodes: [
          {
            id: "DC1",
            author: { login: "a" },
            body: "Left",
            createdAt: "2026-11-20T10:00:00Z",
            url: "c1",
            isAnswer: false,
            replies: {
              totalCount: 25,
              nodes: [{ id: "DC1R1", author: { login: "b" }, body: "Agreed", createdAt: "2026-11-20T11:00:00Z", url: "r1" }, null],
            },
          },
          null,
        ],
      },
    };
    const { fn } = fakeGql({
      DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: true } }],
      GetDiscussion: [{ repository: { discussion: withReplies } }],
    });
    const d = await new DiscussionGateway(fn).get("o", "r", 3);
    expect(d.comments).toEqual([
      {
        id: "DC1",
        author: "a",
        body: "Left",
        createdAt: "2026-11-20T10:00:00Z",
        url: "c1",
        isAnswer: false,
        replies: [{ id: "DC1R1", author: "b", body: "Agreed", createdAt: "2026-11-20T11:00:00Z", url: "r1" }],
        replyCount: 25,
      },
    ]);
    expect(d.commentsNextCursor).toBe("dc-cur");
  });

  it("pages top-level comments by cursor, clamping first to 100", async () => {
    const { fn, calls } = fakeGql({
      DiscussionComments: [
        {
          node: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: "x" },
              nodes: [{ id: "DC51", author: null, body: "Late", createdAt: "2026-11-25T00:00:00Z", url: null, isAnswer: true, replies: { totalCount: 0, nodes: [] } }],
            },
          },
        },
        { node: {} },
      ],
    });
    const gw = new DiscussionGateway(fn);
    const page = await gw.comments("D_3", { after: "dc-cur", first: 500 });
    expect(calls[0]?.vars).toEqual({ id: "D_3", first: 100, after: "dc-cur" });
    expect(page).toEqual({
      items: [{ id: "DC51", author: null, body: "Late", createdAt: "2026-11-25T00:00:00Z", url: null, isAnswer: true, replies: [], replyCount: 0 }],
      nextCursor: null,
    });
    await expect(gw.comments("I_1")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("reads a discussion by node id with its repository, and null for another node type or an unreadable one", async () => {
    const { fn, calls } = fakeGql({
      GetDiscussionById: [{ node: { ...detail, repository: { nameWithOwner: "o/r" } } }, { node: {} }, { node: null }],
    });
    const gw = new DiscussionGateway(fn);
    const d = await gw.getByNodeId("D_3");
    expect(calls.map((c) => c.op)).toEqual(["GetDiscussionById"]);
    expect(calls[0]?.vars).toEqual({ id: "D_3" });
    expect(d).toMatchObject({ id: "D_3", number: 3, repository: "o/r", body: "Which way?" });
    expect(d?.poll?.options.map((o) => o.viewerHasVoted)).toEqual([false, true]);
    expect(await gw.getByNodeId("I_1")).toBeNull();
    expect(await gw.getByNodeId("D_gone")).toBeNull();
  });

  it("returns null when GitHub answers the node id with a NOT_FOUND error", async () => {
    const notFound = (async () => {
      throw new NotFoundError("GitHub resource");
    }) as unknown as ReturnType<typeof fakeGql>["fn"];
    expect(await new DiscussionGateway(notFound).getByNodeId("D_gone")).toBeNull();
  });

  it("throws NotFoundError for a discussion number that does not exist", async () => {
    const { fn } = fakeGql({
      DiscussionsEnabled: [{ repository: { hasDiscussionsEnabled: true } }],
      GetDiscussion: [{ repository: { discussion: null } }],
    });
    await expect(new DiscussionGateway(fn).get("o", "r", 999)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("DiscussionGateway writes", () => {
  it("creates a discussion in a repository when discussions are enabled on it", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabledForNode: [{ node: { hasDiscussionsEnabled: true } }],
      CreateDiscussion: [{ createDiscussion: { discussion: rawSummary(7) } }],
    });
    const created = await new DiscussionGateway(fn).create("R_1", { categoryId: "DC_1", title: "Hello", body: "Body" });
    expect(calls[0]?.vars).toEqual({ id: "R_1" });
    expect(calls[1]?.vars).toEqual({ input: { repositoryId: "R_1", categoryId: "DC_1", title: "Hello", body: "Body" } });
    expect(created.number).toBe(7);
  });

  it("refuses to create a discussion when discussions are off, and sends nothing", async () => {
    const { fn, calls } = fakeGql({ DiscussionsEnabledForNode: [{ node: { hasDiscussionsEnabled: false } }] });
    await expect(new DiscussionGateway(fn).create("R_1", { categoryId: "DC_1", title: "x", body: "y" })).rejects.toBeInstanceOf(
      DiscussionsDisabledError,
    );
    expect(calls.map((c) => c.op)).toEqual(["DiscussionsEnabledForNode"]);
  });

  it("resolves the repository from a discussion node for a comment, and sends the reply target only when given", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabledForNode: [{ node: { repository: { hasDiscussionsEnabled: true } } }, { node: { repository: { hasDiscussionsEnabled: true } } }],
      AddDiscussionComment: [
        { addDiscussionComment: { comment: { id: "DC5", author: { login: "mnich" }, body: "Hi", createdAt: "2026-11-22T00:00:00Z", url: "u5" } } },
        { addDiscussionComment: { comment: { id: "DC6", author: null, body: "Re", createdAt: "2026-11-22T01:00:00Z", url: null } } },
      ],
    });
    const gw = new DiscussionGateway(fn);
    const first = await gw.comment("D_3", "Hi");
    const reply = await gw.comment("D_3", "Re", "DC5");
    expect(first).toEqual({ id: "DC5", author: "mnich", body: "Hi", createdAt: "2026-11-22T00:00:00Z", url: "u5" });
    expect(reply.author).toBeNull();
    expect(calls[1]?.vars).toEqual({ input: { discussionId: "D_3", body: "Hi" } });
    expect(calls[3]?.vars).toEqual({ input: { discussionId: "D_3", body: "Re", replyToId: "DC5" } });
  });

  it("votes on a poll option through its poll's repository", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabledForNode: [{ node: { poll: { discussion: { repository: { hasDiscussionsEnabled: true } } } } }],
      AddPollVote: [{ addDiscussionPollVote: { pollOption: { id: "PO1" } } }],
    });
    await new DiscussionGateway(fn).vote("PO1");
    expect(calls[1]?.vars).toEqual({ input: { pollOptionId: "PO1" } });
  });

  it("refuses a vote when discussions are off for the repository, and sends no vote", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabledForNode: [{ node: { poll: { discussion: { repository: { hasDiscussionsEnabled: false } } } } }],
    });
    await expect(new DiscussionGateway(fn).vote("PO1")).rejects.toBeInstanceOf(DiscussionsDisabledError);
    expect(calls).toHaveLength(1);
  });

  it("marks a comment as the answer through its discussion", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabledForNode: [{ node: { discussion: { repository: { hasDiscussionsEnabled: true } } } }],
      MarkAnswer: [{ markDiscussionCommentAsAnswer: { discussion: { id: "D_3" } } }],
    });
    await new DiscussionGateway(fn).markAnswer("DC1");
    expect(calls[1]?.vars).toEqual({ input: { id: "DC1" } });
  });

  it("reopens a discussion without a reason, and closes one with the reason given", async () => {
    const { fn, calls } = fakeGql({
      DiscussionsEnabledForNode: [
        { node: { repository: { hasDiscussionsEnabled: true } } },
        { node: { repository: { hasDiscussionsEnabled: true } } },
        { node: { repository: { hasDiscussionsEnabled: true } } },
      ],
      ReopenDiscussion: [{ reopenDiscussion: { discussion: { id: "D_3" } } }],
      CloseDiscussion: [{ closeDiscussion: { discussion: { id: "D_3" } } }, { closeDiscussion: { discussion: { id: "D_3" } } }],
    });
    const gw = new DiscussionGateway(fn);
    await gw.setState("D_3", "OPEN");
    await gw.setState("D_3", "CLOSED", "RESOLVED");
    await gw.setState("D_3", "CLOSED");
    expect(calls.filter((c) => c.op === "ReopenDiscussion")[0]?.vars).toEqual({ input: { discussionId: "D_3" } });
    const closes = calls.filter((c) => c.op === "CloseDiscussion");
    expect(closes[0]?.vars).toEqual({ input: { discussionId: "D_3", reason: "RESOLVED" } });
    expect(closes[1]?.vars).toEqual({ input: { discussionId: "D_3" } });
    expect(closes[1]?.vars?.input).not.toHaveProperty("reason");
  });

  it("throws NotFoundError when the id is not a discussion-related node", async () => {
    const { fn } = fakeGql({ DiscussionsEnabledForNode: [{ node: {} }, { node: null }] });
    await expect(new DiscussionGateway(fn).comment("I_1", "x")).rejects.toBeInstanceOf(NotFoundError);
    await expect(new DiscussionGateway(fn).markAnswer("X")).rejects.toBeInstanceOf(NotFoundError);
  });
});
