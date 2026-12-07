import {
  createActingGateways,
  DiscussionsDisabledError,
  GraphQLRequestError,
  NotFoundError,
  type ActingGateways,
  type Category,
  type DiscussionDetail,
  type DiscussionSummary,
  type IssueDetail,
  type IssueSummary,
  type RepoInfo,
} from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { conversionBody, requireVisibilityConfirm } from "./discussions";

const USER = 7;
const BASE = "/api/repos/acme/widgets";

const category: Category = { id: "DIC_q", name: "Q&A", emoji: ":pray:", isAnswerable: true };
const general: Category = { id: "DIC_g", name: "General", emoji: ":speech_balloon:", isAnswerable: false };

function repoInfo(over: Partial<RepoInfo> = {}): RepoInfo {
  return {
    id: "R_1",
    owner: "acme",
    name: "widgets",
    nameWithOwner: "acme/widgets",
    visibility: "PRIVATE",
    defaultBranch: "main",
    archived: false,
    viewerPermission: "WRITE",
    hasDiscussionsEnabled: true,
    hasIssuesEnabled: true,
    ...over,
  };
}

function summary(over: Partial<DiscussionSummary> = {}): DiscussionSummary {
  return {
    id: "D_1",
    number: 3,
    title: "How do widgets nest?",
    url: "https://github.com/acme/widgets/discussions/3",
    state: "OPEN",
    answered: false,
    category,
    author: "ana",
    updatedAt: "2026-11-01T00:00:00Z",
    commentCount: 1,
    hasPoll: true,
    ...over,
  };
}

function detail(over: Partial<DiscussionDetail> = {}): DiscussionDetail {
  return {
    ...summary(),
    body: "Nesting question body",
    poll: {
      id: "DP_1",
      question: "Which?",
      totalVotes: 2,
      viewerHasVoted: false,
      viewerCanVote: true,
      options: [
        { id: "DPO_a", text: "A", votes: 2, viewerHasVoted: false },
        { id: "DPO_b", text: "B", votes: 0, viewerHasVoted: false },
      ],
    },
    comments: [{ id: "DC_1", author: "bo", body: "Try this", createdAt: "2026-11-02T00:00:00Z", url: null, isAnswer: false, replies: [], replyCount: 0 }],
    commentsNextCursor: null,
    ...over,
  };
}

const issue: IssueSummary = {
  id: "I_9",
  number: 41,
  title: "How do widgets nest?",
  state: "OPEN",
  url: "https://github.com/acme/widgets/issues/41",
  labels: [],
  milestone: null,
  assignees: [],
  updatedAt: "2026-11-03T00:00:00Z",
  closedAt: null,
};

const issueDetail: IssueDetail = {
  ...issue,
  body: "b",
  author: "me",
  parent: null,
  subIssues: [],
  subIssuesCompleted: 0,
  subIssuesTotal: 0,
  projectItems: [],
};

function fakeGateways(opts: { repo?: Partial<RepoInfo>; detail?: Partial<DiscussionDetail> } = {}) {
  const calls: string[] = [];
  const track =
    <T,>(name: string, value: T) =>
    async (..._args: unknown[]) => {
      calls.push(name);
      return value;
    };
  const g = {
    repos: { getRepo: vi.fn(track("getRepo", repoInfo(opts.repo))) },
    discussions: {
      categories: vi.fn(track("categories", [category, general])),
      list: vi.fn(track("list", { items: [summary()], nextCursor: "c2" })),
      get: vi.fn(track("get", detail(opts.detail))),
      create: vi.fn(track("create", summary({ id: "D_new", number: 4 }))),
      comment: vi.fn(track("comment", { id: "DC_new", author: "me", body: "x", createdAt: "2026-11-04T00:00:00Z", url: null })),
      vote: vi.fn(track("vote", undefined)),
      markAnswer: vi.fn(track("markAnswer", undefined)),
      setState: vi.fn(track("setState", undefined)),
      comments: vi.fn(track("comments", { items: [{ id: "DC_51", author: "ada", body: "later", createdAt: "2026-11-05T00:00:00Z", url: null, isAnswer: false, replies: [], replyCount: 0 }], nextCursor: null })),
    },
    issues: {
      create: vi.fn(track("createIssue", issue)),
      getByNodeId: vi.fn(track("getByNodeId", issueDetail as IssueDetail | null)),
    },
    projects: { addItem: vi.fn(track("addItem", {})) },
  };
  return { g, calls, acting: g as unknown as ActingGateways };
}

async function start(gateways: ActingGateways) {
  const store = new MemoryStore();
  const github = createFakeGitHubPort({ forUser: vi.fn(async () => gateways) });
  const app = await buildApp({
    store,
    github,
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
  });
  const sid = await store.createSession(USER, 60_000);
  const cookie = `op_sid=${encodeURIComponent(app.signCookie(sid))}`;
  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { cookie, ...(method === "GET" ? {} : { "content-type": "application/json" }) },
      ...(method === "GET" ? {} : { payload: JSON.stringify(payload ?? {}) }),
    });
  return { app, store, call };
}

const unprocessable = () => new GraphQLRequestError(null, "Something GitHub refused", 200);

describe("GET discussion-categories", () => {
  it("returns the categories as the signed-in person", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    const res = await call("GET", `${BASE}/discussion-categories`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ categories: [category, general] });
    expect(g.discussions.categories).toHaveBeenCalledWith("acme", "widgets");
  });

  it("400 for a bad repository name", async () => {
    const { acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("GET", "/api/repos/acme/..%2F/discussion-categories")).statusCode).toBe(400);
    expect((await call("GET", "/api/repos/-bad/widgets/discussion-categories")).statusCode).toBe(400);
  });

  it("409 when Discussions are disabled, through the real gateway", async () => {
    const gql = vi.fn(async () => ({ repository: { hasDiscussionsEnabled: false } })) as never;
    const acting = createActingGateways({ gql, rest: (async () => ({ status: 200, data: {}, headers: {} })) as never });
    const { call } = await start(acting);
    const res = await call("GET", `${BASE}/discussion-categories`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "Discussions are not enabled on this repository" });
  });

  it("422 from GitHub", async () => {
    const { g, acting } = fakeGateways();
    g.discussions.categories.mockRejectedValueOnce(unprocessable());
    const { call } = await start(acting);
    const res = await call("GET", `${BASE}/discussion-categories`);
    expect(res.statusCode).toBe(422);
  });
});

describe("GET discussions", () => {
  it("maps the filters and the cursor", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    const res = await call("GET", `${BASE}/discussions?categoryId=DIC_q&answered=false&state=closed&cursor=abc`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [summary()], nextCursor: "c2" });
    expect(g.discussions.list).toHaveBeenCalledWith("acme", "widgets", { categoryId: "DIC_q", answered: false, states: ["CLOSED"], first: 25, after: "abc" });
  });

  it("defaults to open, and all sends no state filter", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    await call("GET", `${BASE}/discussions`);
    expect(g.discussions.list.mock.calls[0]?.[2]).toMatchObject({ states: ["OPEN"], after: null });
    await call("GET", `${BASE}/discussions?state=all`);
    expect(g.discussions.list.mock.calls[1]?.[2]).toMatchObject({ states: undefined });
  });

  it("400 for a bad state, category id or answered value", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("GET", `${BASE}/discussions?state=locked`)).statusCode).toBe(400);
    expect((await call("GET", `${BASE}/discussions?categoryId=${encodeURIComponent("a b")}`)).statusCode).toBe(400);
    expect((await call("GET", `${BASE}/discussions?answered=maybe`)).statusCode).toBe(400);
    expect(g.discussions.list).not.toHaveBeenCalled();
  });

  it("409 when disabled and 422 from GitHub", async () => {
    const { g, acting } = fakeGateways();
    g.discussions.list.mockRejectedValueOnce(new DiscussionsDisabledError("off")).mockRejectedValueOnce(unprocessable());
    const { call } = await start(acting);
    expect((await call("GET", `${BASE}/discussions`)).statusCode).toBe(409);
    expect((await call("GET", `${BASE}/discussions`)).statusCode).toBe(422);
  });
});

describe("POST discussions", () => {
  const body = { categoryId: "DIC_q", title: "New", body: "Hello" };

  it("creates in the repository's node id and answers 201", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    const res = await call("POST", `${BASE}/discussions`, body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: "D_new", number: 4 });
    expect(g.discussions.create).toHaveBeenCalledWith("R_1", body);
  });

  it("400 for a missing title, an empty body or a bad category id", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions`, { categoryId: "DIC_q", body: "x" })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/discussions`, { ...body, body: "" })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/discussions`, { ...body, categoryId: "has space" })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/discussions`, { ...body, visibilityConfirm: "PRIVATE" })).statusCode).toBe(400);
    expect(g.discussions.create).not.toHaveBeenCalled();
  });

  it("404 for a category from somewhere else", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions`, { ...body, categoryId: "DIC_other" })).statusCode).toBe(404);
    expect(g.discussions.create).not.toHaveBeenCalled();
  });

  it("409 before any write when Discussions are disabled", async () => {
    const { g, acting } = fakeGateways({ repo: { hasDiscussionsEnabled: false } });
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions`, body)).statusCode).toBe(409);
    expect(g.discussions.create).not.toHaveBeenCalled();
  });

  it("422 on a public repository without visibilityConfirm, and success with it", async () => {
    const { g, acting } = fakeGateways({ repo: { visibility: "PUBLIC" } });
    const { call } = await start(acting);
    const refused = await call("POST", `${BASE}/discussions`, body);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ gate: "visibility" });
    expect(g.discussions.create).not.toHaveBeenCalled();
    expect((await call("POST", `${BASE}/discussions`, { ...body, visibilityConfirm: "PUBLIC" })).statusCode).toBe(201);
  });

  it("422 from GitHub", async () => {
    const { g, acting } = fakeGateways();
    g.discussions.create.mockRejectedValueOnce(unprocessable());
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions`, body)).statusCode).toBe(422);
  });
});

describe("GET discussions/:number", () => {
  it("returns the detail with no conversion", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    const res = await call("GET", `${BASE}/discussions/3`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "D_1", number: 3, conversion: null });
    expect(g.discussions.get).toHaveBeenCalledWith("acme", "widgets", 3);
  });

  it("returns the stored conversion, read through GitHub as the viewer", async () => {
    const { g, acting } = fakeGateways();
    const { call, store } = await start(acting);
    await store.linkDiscussionIssue("D_1", "I_9", USER);
    const res = await call("GET", `${BASE}/discussions/3`);
    expect(res.json().conversion).toEqual({ issue: { id: "I_9", number: 41, title: issue.title, url: issue.url, state: "OPEN" } });
    expect(g.issues.getByNodeId).toHaveBeenCalledWith("I_9");
  });

  it("hides the issue the viewer cannot read", async () => {
    const { g, acting } = fakeGateways();
    g.issues.getByNodeId.mockResolvedValueOnce(null);
    const { call, store } = await start(acting);
    await store.linkDiscussionIssue("D_1", "I_9", USER);
    expect((await call("GET", `${BASE}/discussions/3`)).json().conversion).toEqual({ issue: null });
  });

  it("400 for a bad number, 409 when disabled, 422 from GitHub", async () => {
    const { g, acting } = fakeGateways();
    g.discussions.get.mockRejectedValueOnce(new DiscussionsDisabledError("off")).mockRejectedValueOnce(unprocessable());
    const { call } = await start(acting);
    expect((await call("GET", `${BASE}/discussions/0`)).statusCode).toBe(400);
    expect((await call("GET", `${BASE}/discussions/abc`)).statusCode).toBe(400);
    expect((await call("GET", `${BASE}/discussions/3`)).statusCode).toBe(409);
    expect((await call("GET", `${BASE}/discussions/3`)).statusCode).toBe(422);
  });
});

describe("POST discussions/:number/comments", () => {
  it("comments on the discussion's node id, and replies to a comment in it", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/comments`, { body: "Hi" })).statusCode).toBe(201);
    expect(g.discussions.comment).toHaveBeenLastCalledWith("D_1", "Hi", undefined);
    expect((await call("POST", `${BASE}/discussions/3/comments`, { body: "Re", replyToId: "DC_1" })).statusCode).toBe(201);
    expect(g.discussions.comment).toHaveBeenLastCalledWith("D_1", "Re", "DC_1");
  });

  it("404 for a reply to a comment in another discussion", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/comments`, { body: "Re", replyToId: "DC_elsewhere" })).statusCode).toBe(404);
    expect(g.discussions.comment).not.toHaveBeenCalled();
  });

  it("400 for an empty body", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/comments`, { body: "" })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/discussions/3/comments`, {})).statusCode).toBe(400);
    expect(g.discussions.comment).not.toHaveBeenCalled();
  });

  it("409 before any write when disabled", async () => {
    const { g, acting } = fakeGateways({ repo: { hasDiscussionsEnabled: false } });
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/comments`, { body: "Hi" })).statusCode).toBe(409);
    expect(g.discussions.comment).not.toHaveBeenCalled();
  });

  it("422 on a public repository without the confirm, and 422 from GitHub", async () => {
    const pub = fakeGateways({ repo: { visibility: "PUBLIC" } });
    const { call } = await start(pub.acting);
    expect((await call("POST", `${BASE}/discussions/3/comments`, { body: "Hi" })).statusCode).toBe(422);
    expect(pub.g.discussions.comment).not.toHaveBeenCalled();
    pub.g.discussions.comment.mockRejectedValueOnce(unprocessable());
    expect((await call("POST", `${BASE}/discussions/3/comments`, { body: "Hi", visibilityConfirm: "PUBLIC" })).statusCode).toBe(422);
  });
});

describe("POST discussions/:number/poll-votes", () => {
  it("votes for an option of this discussion's poll", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/poll-votes`, { pollOptionId: "DPO_b" })).statusCode).toBe(204);
    expect(g.discussions.vote).toHaveBeenCalledWith("DPO_b");
  });

  it("needs visibilityConfirm on a public repository, because a vote cannot be undone", async () => {
    const { g, acting } = fakeGateways({ repo: { visibility: "PUBLIC" } });
    const { call } = await start(acting);
    const refused = await call("POST", `${BASE}/discussions/3/poll-votes`, { pollOptionId: "DPO_b" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().gate).toBe("visibility");
    expect(g.discussions.vote).not.toHaveBeenCalled();
    expect((await call("POST", `${BASE}/discussions/3/poll-votes`, { pollOptionId: "DPO_b", visibilityConfirm: "PUBLIC" })).statusCode).toBe(204);
  });

  it("404 for an option of another poll, 422 when the viewer cannot vote", async () => {
    const { g, acting } = fakeGateways({ detail: { poll: { ...detail().poll!, viewerCanVote: false } } });
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/poll-votes`, { pollOptionId: "DPO_x" })).statusCode).toBe(404);
    expect((await call("POST", `${BASE}/discussions/3/poll-votes`, { pollOptionId: "DPO_a" })).statusCode).toBe(422);
    expect(g.discussions.vote).not.toHaveBeenCalled();
  });

  it("400 without an option id, 409 when disabled, 422 from GitHub", async () => {
    const off = fakeGateways({ repo: { hasDiscussionsEnabled: false } });
    const a = await start(off.acting);
    expect((await a.call("POST", `${BASE}/discussions/3/poll-votes`, {})).statusCode).toBe(400);
    expect((await a.call("POST", `${BASE}/discussions/3/poll-votes`, { pollOptionId: "DPO_a" })).statusCode).toBe(409);
    expect(off.g.discussions.vote).not.toHaveBeenCalled();
    const on = fakeGateways();
    on.g.discussions.vote.mockRejectedValueOnce(unprocessable());
    const b = await start(on.acting);
    expect((await b.call("POST", `${BASE}/discussions/3/poll-votes`, { pollOptionId: "DPO_a" })).statusCode).toBe(422);
  });
});

describe("POST discussions/:number/answer", () => {
  it("marks a comment of this discussion", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/answer`, { commentId: "DC_1" })).statusCode).toBe(204);
    expect(g.discussions.markAnswer).toHaveBeenCalledWith("DC_1");
  });

  it("refuses a category that takes no answers, and a comment from elsewhere", async () => {
    const noAnswers = fakeGateways({ detail: { category: general } });
    const a = await start(noAnswers.acting);
    expect((await a.call("POST", `${BASE}/discussions/3/answer`, { commentId: "DC_1" })).statusCode).toBe(422);
    const elsewhere = fakeGateways();
    const b = await start(elsewhere.acting);
    expect((await b.call("POST", `${BASE}/discussions/3/answer`, { commentId: "DC_9" })).statusCode).toBe(404);
    expect(noAnswers.g.discussions.markAnswer).not.toHaveBeenCalled();
    expect(elsewhere.g.discussions.markAnswer).not.toHaveBeenCalled();
  });

  it("400 for a bad id, 409 when disabled, 422 from GitHub", async () => {
    const off = fakeGateways({ repo: { hasDiscussionsEnabled: false } });
    const a = await start(off.acting);
    expect((await a.call("POST", `${BASE}/discussions/3/answer`, { commentId: "a/b" })).statusCode).toBe(400);
    expect((await a.call("POST", `${BASE}/discussions/3/answer`, { commentId: "DC_1" })).statusCode).toBe(409);
    expect(off.g.discussions.markAnswer).not.toHaveBeenCalled();
    const on = fakeGateways();
    on.g.discussions.markAnswer.mockRejectedValueOnce(unprocessable());
    const b = await start(on.acting);
    expect((await b.call("POST", `${BASE}/discussions/3/answer`, { commentId: "DC_1" })).statusCode).toBe(422);
  });
});

describe("PUT discussions/:number/state", () => {
  it("closes with a reason and reopens without one", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("PUT", `${BASE}/discussions/3/state`, { state: "CLOSED", reason: "OUTDATED" })).statusCode).toBe(204);
    expect(g.discussions.setState).toHaveBeenLastCalledWith("D_1", "CLOSED", "OUTDATED");
    expect((await call("PUT", `${BASE}/discussions/3/state`, { state: "OPEN" })).statusCode).toBe(204);
    expect(g.discussions.setState).toHaveBeenLastCalledWith("D_1", "OPEN", undefined);
  });

  it("400 for a bad state, a bad reason, or a reason on reopen", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("PUT", `${BASE}/discussions/3/state`, { state: "LOCKED" })).statusCode).toBe(400);
    expect((await call("PUT", `${BASE}/discussions/3/state`, { state: "CLOSED", reason: "SPAM" })).statusCode).toBe(400);
    expect((await call("PUT", `${BASE}/discussions/3/state`, { state: "OPEN", reason: "RESOLVED" })).statusCode).toBe(400);
    expect(g.discussions.setState).not.toHaveBeenCalled();
  });

  it("409 when disabled, 422 from GitHub", async () => {
    const off = fakeGateways({ repo: { hasDiscussionsEnabled: false } });
    const a = await start(off.acting);
    expect((await a.call("PUT", `${BASE}/discussions/3/state`, { state: "CLOSED" })).statusCode).toBe(409);
    expect(off.g.discussions.setState).not.toHaveBeenCalled();
    const on = fakeGateways();
    on.g.discussions.setState.mockRejectedValueOnce(unprocessable());
    const b = await start(on.acting);
    expect((await b.call("PUT", `${BASE}/discussions/3/state`, { state: "CLOSED" })).statusCode).toBe(422);
  });
});

describe("POST discussions/:number/convert", () => {
  it("creates the issue with the discussion URL, then comments, then stores the link once", async () => {
    const { g, calls, acting } = fakeGateways();
    const { call, store } = await start(acting);
    const link = vi.spyOn(store, "linkDiscussionIssue");
    const res = await call("POST", `${BASE}/discussions/3/convert`, { labelIds: ["LA_1"] });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ issue, linked: true });

    const [repoId, input] = g.issues.create.mock.calls[0] as unknown as [string, { title: string; body: string; labelIds?: string[] }];
    expect(repoId).toBe("R_1");
    expect(input.title).toBe(detail().title);
    expect(input.body).toContain(detail().url);
    expect(input.body).toContain("Nesting question body");
    expect(input.labelIds).toEqual(["LA_1"]);

    expect(g.discussions.comment).toHaveBeenCalledWith("D_1", `Converted to issue ${issue.url}`);
    expect(calls.indexOf("comment")).toBeGreaterThan(calls.indexOf("createIssue"));
    expect(link).toHaveBeenCalledTimes(1);
    expect(link).toHaveBeenCalledWith("D_1", "I_9", USER);
    expect(await store.issueForDiscussion("D_1")).toEqual({ issueId: "I_9", linkedBy: USER });
    // D13: the discussion stays open by default.
    expect(g.discussions.setState).not.toHaveBeenCalled();
    expect(g.projects.addItem).not.toHaveBeenCalled();
  });

  it("a second convert returns the existing issue and writes nothing", async () => {
    const { g, acting } = fakeGateways();
    const { call, store } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/convert`, {})).statusCode).toBe(201);
    const link = vi.spyOn(store, "linkDiscussionIssue");
    const again = await call("POST", `${BASE}/discussions/3/convert`, {});
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ issue: { id: "I_9", number: 41 }, linked: true, existing: true });
    expect(g.issues.create).toHaveBeenCalledTimes(1);
    expect(g.discussions.comment).toHaveBeenCalledTimes(1);
    expect(link).not.toHaveBeenCalled();
  });

  it("keeps an edited body's link, adds the URL when it was removed, and uses the given title", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    await call("POST", `${BASE}/discussions/3/convert`, { title: "Nesting", body: "Short summary" });
    const input = g.issues.create.mock.calls[0]?.[1] as unknown as { title: string; body: string };
    expect(input.title).toBe("Nesting");
    expect(input.body.startsWith("Short summary")).toBe(true);
    expect(input.body).toContain(detail().url);
  });

  it("closes the discussion only when asked, and adds the issue to the chosen boards", async () => {
    const { g, calls, acting } = fakeGateways();
    const { call } = await start(acting);
    const res = await call("POST", `${BASE}/discussions/3/convert`, { closeDiscussion: true, projectIds: ["PVT_1", "PVT_2"] });
    expect(res.statusCode).toBe(201);
    // The boards go into the createIssue call itself (CreateIssueInput.projectV2Ids), not separate adds.
    const input = g.issues.create.mock.calls[0]?.[1] as unknown as { projectV2Ids?: string[] };
    expect(input.projectV2Ids).toEqual(["PVT_1", "PVT_2"]);
    expect(g.projects.addItem).not.toHaveBeenCalled();
    expect(g.discussions.setState).toHaveBeenCalledWith("D_1", "CLOSED", "RESOLVED");
    expect(calls.indexOf("setState")).toBeGreaterThan(calls.indexOf("comment"));
  });

  it("needs visibilityConfirm on a public repository", async () => {
    const { g, acting } = fakeGateways({ repo: { visibility: "PUBLIC" } });
    const { call } = await start(acting);
    const refused = await call("POST", `${BASE}/discussions/3/convert`, {});
    expect(refused.statusCode).toBe(422);
    expect(refused.json().gate).toBe("visibility");
    expect(g.issues.create).not.toHaveBeenCalled();
    expect((await call("POST", `${BASE}/discussions/3/convert`, { visibilityConfirm: "PUBLIC" })).statusCode).toBe(201);
  });

  it("400 for bad input", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/convert`, { title: "" })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/discussions/3/convert`, { labelIds: ["bad id"] })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/discussions/3/convert`, { labelIds: Array.from({ length: 21 }, (_, i) => `L_${i}`) })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/discussions/3/convert`, { closeDiscussion: "yes please" })).statusCode).toBe(400);
    expect(g.issues.create).not.toHaveBeenCalled();
  });

  it("409 before any write when Discussions or Issues are disabled", async () => {
    const noDiscussions = fakeGateways({ repo: { hasDiscussionsEnabled: false } });
    const a = await start(noDiscussions.acting);
    expect((await a.call("POST", `${BASE}/discussions/3/convert`, {})).statusCode).toBe(409);
    expect(noDiscussions.g.issues.create).not.toHaveBeenCalled();
    const noIssues = fakeGateways({ repo: { hasIssuesEnabled: false } });
    const b = await start(noIssues.acting);
    expect((await b.call("POST", `${BASE}/discussions/3/convert`, {})).statusCode).toBe(409);
    expect(noIssues.g.issues.create).not.toHaveBeenCalled();
  });

  it("422 from GitHub stores no link and posts no comment", async () => {
    const { g, acting } = fakeGateways();
    g.issues.create.mockRejectedValueOnce(unprocessable());
    const { call, store } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/convert`, {})).statusCode).toBe(422);
    expect(g.discussions.comment).not.toHaveBeenCalled();
    expect(await store.issueForDiscussion("D_1")).toBeNull();
  });

  it("a comment failure after createIssue keeps the link, so a retry does not create a second issue", async () => {
    const { g, acting } = fakeGateways();
    g.discussions.comment.mockRejectedValueOnce(unprocessable());
    const { call } = await start(acting);
    expect((await call("POST", `${BASE}/discussions/3/convert`, {})).statusCode).toBe(422);
    const retry = await call("POST", `${BASE}/discussions/3/convert`, {});
    expect(retry.statusCode).toBe(200);
    expect(retry.json().existing).toBe(true);
    expect(g.issues.create).toHaveBeenCalledTimes(1);
  });
});

describe("helpers", () => {
  it("requireVisibilityConfirm passes private and internal repositories", () => {
    expect(() => requireVisibilityConfirm({ visibility: "PRIVATE", nameWithOwner: "a/b" }, undefined)).not.toThrow();
    expect(() => requireVisibilityConfirm({ visibility: "INTERNAL", nameWithOwner: "a/b" }, undefined)).not.toThrow();
    expect(() => requireVisibilityConfirm({ visibility: "PUBLIC", nameWithOwner: "a/b" }, undefined)).toThrow(/public/);
    expect(() => requireVisibilityConfirm({ visibility: "PUBLIC", nameWithOwner: "a/b" }, "PUBLIC")).not.toThrow();
  });

  it("conversionBody stays within GitHub's body limit and always carries the URL", () => {
    const d = { url: "https://github.com/a/b/discussions/1", body: "x".repeat(70_000) };
    const body = conversionBody(d, undefined);
    expect(body.length).toBeLessThanOrEqual(65536);
    expect(body.endsWith(d.url)).toBe(true);
    expect(conversionBody(d, `See ${d.url}`)).toBe(`See ${d.url}`);
  });
});

describe("GET more discussion comments", () => {
  it("returns the next page after the cursor, as the signed-in person", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    const res = await call("GET", "/api/discussions/D_kwDO123/comments?cursor=Y3Vyc29yOjUw");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ comments: [{ id: "DC_51", body: "later" }], nextCursor: null });
    expect(g.discussions.comments).toHaveBeenCalledWith("D_kwDO123", { first: 50, after: "Y3Vyc29yOjUw" });
  });

  it("needs a cursor, and answers 404 when GitHub says the discussion is not there for the caller", async () => {
    const { g, acting } = fakeGateways();
    const { call } = await start(acting);
    expect((await call("GET", "/api/discussions/D_kwDO123/comments")).statusCode).toBe(400);
    g.discussions.comments.mockRejectedValueOnce(new NotFoundError("Discussion D_x"));
    expect((await call("GET", "/api/discussions/D_x/comments?cursor=abc")).statusCode).toBe(404);
  });
});
