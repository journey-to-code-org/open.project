import { createActingGateways, GraphQLRequestError } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { describe, expect, it } from "vitest";
import { fakeGql, fakeRest } from "@open-project/core/testing";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";

// Routes of DESIGN.md 5.3 through the real app, the fake GitHub port and the real core gateways over a
// fake GraphQL function, so each test sees the exact documents and variables a route sends.

function rawRepo(over: Partial<{ visibility: string; hasIssuesEnabled: boolean }> = {}) {
  return {
    id: "R_1",
    name: "widgets",
    nameWithOwner: "acme/widgets",
    owner: { login: "acme" },
    visibility: over.visibility ?? "PRIVATE",
    isArchived: false,
    viewerPermission: "WRITE",
    hasDiscussionsEnabled: false,
    hasIssuesEnabled: over.hasIssuesEnabled ?? true,
    defaultBranchRef: { name: "main" },
  };
}
const repoAnswer = (over?: Parameters<typeof rawRepo>[0]) => ({ repository: rawRepo(over) });

function rawSummary(id: string, number: number) {
  return {
    id,
    number,
    title: `Issue ${number}`,
    state: "OPEN",
    url: `https://github.com/acme/widgets/issues/${number}`,
    closedAt: null,
    updatedAt: "2026-11-01T00:00:00Z",
    labels: { nodes: [] },
    milestone: null,
    assignees: { totalCount: 0, nodes: [] },
  };
}
function issueAnswer(id = "I_7", number = 7) {
  return {
    repository: {
      issue: {
        ...rawSummary(id, number),
        body: "text",
        author: { login: "amy" },
        parent: null,
        subIssues: { nodes: [rawSummary("I_8", 8)] },
        subIssuesSummary: { completed: 0, total: 1 },
        projectItems: { nodes: [] },
      },
    },
  };
}

async function start(gqlAnswers: Record<string, unknown[]> = {}) {
  const gql = fakeGql(gqlAnswers);
  const throwing = (async (query: string, vars?: Record<string, unknown>) => {
    const out = await gql.fn(query, vars);
    if (out instanceof Error) throw out;
    return out;
  }) as typeof gql.fn;
  const gateways = createActingGateways({ gql: throwing, rest: fakeRest({}).fn });
  const store = new MemoryStore();
  const app = await buildApp({
    store,
    github: createFakeGitHubPort({ forUser: async () => gateways }),
    processor: {} as never,
    feed: new LiveFeed({ access: { viewerCanRead: async () => false, contentReadable: async () => false, projectReadable: async () => false } }),
    sessionSecret: "x".repeat(32),
    webhookSecret: "w",
    webUrl: "http://web",
    publicUrl: "http://api",
  });
  const sid = await store.createSession(7, 60_000);
  const cookie = `op_sid=${encodeURIComponent(app.signCookie(sid))}`;
  const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, body?: unknown) =>
    app.inject({
      method,
      url,
      headers: method === "GET" ? { cookie } : { cookie, "content-type": "application/json" },
      ...(method === "GET" ? {} : { payload: JSON.stringify(body ?? {}) }),
    });
  const ops = () => gql.calls.map((c) => c.op);
  const last = (op: string) => [...gql.calls].reverse().find((c) => c.op === op);
  return { call, gql, ops, last };
}

const BASE = "/api/repos/acme/widgets/issues";
const emptyPage = { repository: { issues: { nodes: [rawSummary("I_1", 1)], pageInfo: { hasNextPage: true, endCursor: "CUR2" } } } };

describe("GET issues", () => {
  it("maps the filters to IssueFilters and returns a cursor page", async () => {
    const { call, gql } = await start({ ListIssues: [emptyPage] });
    const res = await call("GET", `${BASE}?state=closed&label=bug&milestone=3&assignee=amy&cursor=CUR1`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ items: [{ id: "I_1", number: 1 }], nextCursor: "CUR2" });
    expect(gql.calls[0]?.vars).toEqual({
      owner: "acme",
      name: "widgets",
      first: 25,
      after: "CUR1",
      states: ["CLOSED"],
      // labels is a list and milestoneNumber a String (schema:14782, 14795).
      filterBy: { labels: ["bug"], milestoneNumber: "3", assignee: "amy" },
    });
  });

  it("defaults to open issues, and state=all sends no state filter", async () => {
    const { call, gql } = await start({ ListIssues: [emptyPage, emptyPage] });
    await call("GET", BASE);
    expect(gql.calls[0]?.vars).toMatchObject({ states: ["OPEN"], filterBy: null, after: null });
    await call("GET", `${BASE}?state=all`);
    expect(gql.calls[1]?.vars).toMatchObject({ states: null });
  });

  it("refuses a bad state, milestone or assignee with 400", async () => {
    const { call, ops } = await start();
    expect((await call("GET", `${BASE}?state=later`)).statusCode).toBe(400);
    expect((await call("GET", `${BASE}?milestone=0`)).statusCode).toBe(400);
    expect((await call("GET", `${BASE}?assignee=${"a".repeat(40)}`)).statusCode).toBe(400);
    expect(ops()).toEqual([]);
  });
});

describe("POST issues", () => {
  const created = { createIssue: { issue: rawSummary("I_9", 9) } };

  it("creates an issue, resolving the parent issue number to its node id", async () => {
    const { call, last } = await start({ RepoInfo: [repoAnswer()], GetIssue: [issueAnswer("I_2", 2)], CreateIssue: [created] });
    const res = await call("POST", BASE, {
      title: "New",
      body: "b",
      labelIds: ["LA_1"],
      milestoneId: "MI_1",
      assigneeIds: ["U_1"],
      parentIssueNumber: 2,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: "I_9", number: 9 });
    expect(last("CreateIssue")?.vars).toEqual({
      input: { repositoryId: "R_1", title: "New", body: "b", labelIds: ["LA_1"], milestoneId: "MI_1", assigneeIds: ["U_1"], parentIssueId: "I_2" },
    });
  });

  it("is 409 when the repository has issues turned off (hasIssuesEnabled, D13)", async () => {
    const { call, ops } = await start({ RepoInfo: [repoAnswer({ hasIssuesEnabled: false })] });
    const res = await call("POST", BASE, { title: "New" });
    expect(res.statusCode).toBe(409);
    expect(ops()).toEqual(["RepoInfo"]);
  });

  it("needs visibilityConfirm on a public repository and creates nothing without it", async () => {
    const { call, ops } = await start({ RepoInfo: [repoAnswer({ visibility: "PUBLIC" }), repoAnswer({ visibility: "PUBLIC" })], CreateIssue: [created] });
    const refused = await call("POST", BASE, { title: "New" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().gate).toBe("visibility");
    expect(ops()).not.toContain("CreateIssue");
    expect((await call("POST", BASE, { title: "New", visibilityConfirm: "PUBLIC" })).statusCode).toBe(201);
  });

  it("refuses a missing title, a bad node id and a wrong visibilityConfirm with 400", async () => {
    const { call, ops } = await start();
    expect((await call("POST", BASE, { body: "no title" })).statusCode).toBe(400);
    expect((await call("POST", BASE, { title: "x", labelIds: ["bad id"] })).statusCode).toBe(400);
    expect((await call("POST", BASE, { title: "x", visibilityConfirm: "PRIVATE" })).statusCode).toBe(400);
    expect(ops()).toEqual([]);
  });

  it("maps a GitHub rejection to 422", async () => {
    const { call } = await start({
      RepoInfo: [repoAnswer()],
      CreateIssue: [new GraphQLRequestError("UNPROCESSABLE", "Could not resolve to a node with the global id of 'LA_x'", 200)],
    });
    expect((await call("POST", BASE, { title: "x", labelIds: ["LA_x"] })).statusCode).toBe(422);
  });
});

describe("issue detail and edits", () => {
  it("returns the issue detail with sub-issues", async () => {
    const { call } = await start({ GetIssue: [issueAnswer()] });
    const res = await call("GET", `${BASE}/7`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "I_7", subIssuesTotal: 1, subIssues: [{ number: 8 }] });
  });

  it("is 404 when the issue does not exist", async () => {
    const { call } = await start({ GetIssue: [{ repository: { issue: null } }] });
    expect((await call("GET", `${BASE}/99`)).statusCode).toBe(404);
  });

  it("replaces the label set and clears the milestone by the issue's node id", async () => {
    const { call, last } = await start({ RepoInfo: [repoAnswer()], GetIssue: [issueAnswer()], UpdateIssue: [{}] });
    const res = await call("PATCH", `${BASE}/7`, { labelIds: ["LA_1", "LA_2"], milestoneId: null, state: "CLOSED" });
    expect(res.statusCode).toBe(204);
    expect(last("UpdateIssue")?.vars).toEqual({ input: { id: "I_7", labelIds: ["LA_1", "LA_2"], milestoneId: null, state: "CLOSED" } });
  });

  it("accepts a replacement label set larger than 20, up to GitHub's 100 per issue", async () => {
    const labelIds = Array.from({ length: 22 }, (_, i) => `LA_${i}`);
    const { call, last } = await start({ RepoInfo: [repoAnswer()], GetIssue: [issueAnswer()], UpdateIssue: [{}] });
    expect((await call("PATCH", `${BASE}/7`, { labelIds })).statusCode).toBe(204);
    expect(last("UpdateIssue")?.vars).toEqual({ input: { id: "I_7", labelIds } });
    const tooMany = Array.from({ length: 101 }, (_, i) => `LA_${i}`);
    expect((await call("PATCH", `${BASE}/7`, { labelIds: tooMany })).statusCode).toBe(400);
  });

  it("refuses an empty edit and a bad state with 400", async () => {
    const { call, ops } = await start();
    expect((await call("PATCH", `${BASE}/7`, {})).statusCode).toBe(400);
    expect((await call("PATCH", `${BASE}/7`, { visibilityConfirm: "PUBLIC" })).statusCode).toBe(400);
    expect((await call("PATCH", `${BASE}/7`, { state: "DONE" })).statusCode).toBe(400);
    expect(ops()).toEqual([]);
  });

  it("needs visibilityConfirm to close an issue on a public repository", async () => {
    const { call, ops } = await start({ RepoInfo: [repoAnswer({ visibility: "PUBLIC" })] });
    expect((await call("PATCH", `${BASE}/7`, { state: "CLOSED" })).statusCode).toBe(422);
    expect(ops()).toEqual(["RepoInfo"]);
  });

  it("is 404 for an edit of a missing issue", async () => {
    const { call, ops } = await start({ RepoInfo: [repoAnswer()], GetIssue: [{ repository: { issue: null } }] });
    expect((await call("PATCH", `${BASE}/99`, { title: "x" })).statusCode).toBe(404);
    expect(ops()).not.toContain("UpdateIssue");
  });
});

describe("issue assignees", () => {
  it("replaces the assignees when GitHub's list matches the expected list", async () => {
    const { call, last } = await start({
      RepoInfo: [repoAnswer()],
      GetIssue: [issueAnswer()],
      IssueAssignees: [{ node: { assignees: { totalCount: 1, nodes: [{ id: "U_1" }] } } }],
      ReplaceActors: [{}],
    });
    const res = await call("PUT", `${BASE}/7/assignees`, { assigneeIds: ["U_1", "U_2"], expectedAssigneeIds: ["U_1"] });
    expect(res.statusCode).toBe(204);
    expect(last("ReplaceActors")?.vars).toEqual({ assignableId: "I_7", actorIds: ["U_1", "U_2"] });
  });

  it("is 409 when the assignees changed, and replaces nothing", async () => {
    const { call, ops } = await start({
      RepoInfo: [repoAnswer()],
      GetIssue: [issueAnswer()],
      IssueAssignees: [{ node: { assignees: { totalCount: 1, nodes: [{ id: "U_3" }] } } }],
    });
    const res = await call("PUT", `${BASE}/7/assignees`, { assigneeIds: ["U_2"], expectedAssigneeIds: ["U_1"] });
    expect(res.statusCode).toBe(409);
    expect(ops()).not.toContain("ReplaceActors");
  });

  it("needs both lists (400)", async () => {
    const { call } = await start();
    expect((await call("PUT", `${BASE}/7/assignees`, { assigneeIds: ["U_2"] })).statusCode).toBe(400);
  });
});

describe("comments", () => {
  const comment = { id: "IC_1", author: { login: "amy" }, body: "hi", createdAt: "2026-11-02T00:00:00Z", url: null };

  it("lists comments by the issue's node id", async () => {
    const { call, last } = await start({ GetIssue: [issueAnswer()], IssueComments: [{ node: { comments: { nodes: [comment] } } }] });
    const res = await call("GET", `${BASE}/7/comments?first=10`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ id: "IC_1", author: "amy", body: "hi", createdAt: "2026-11-02T00:00:00Z", url: null }]);
    expect(last("IssueComments")?.vars).toEqual({ id: "I_7", first: 10 });
  });

  it("adds a comment", async () => {
    const { call, last } = await start({
      RepoInfo: [repoAnswer()],
      GetIssue: [issueAnswer()],
      AddComment: [{ addComment: { commentEdge: { node: comment } } }],
    });
    const res = await call("POST", `${BASE}/7/comments`, { body: "hi" });
    expect(res.statusCode).toBe(201);
    expect(last("AddComment")?.vars).toEqual({ subjectId: "I_7", body: "hi" });
  });

  it("refuses an empty comment with 400 and needs visibilityConfirm when public", async () => {
    const { call, ops } = await start({ RepoInfo: [repoAnswer({ visibility: "PUBLIC" })] });
    expect((await call("POST", `${BASE}/7/comments`, { body: "" })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/7/comments`, { body: "   " })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/7/comments`, { body: "hi" })).statusCode).toBe(422);
    expect(ops()).not.toContain("AddComment");
  });
});

describe("sub-issues", () => {
  it("adds a sub-issue to the path's issue", async () => {
    const { call, last } = await start({ RepoInfo: [repoAnswer()], GetIssue: [issueAnswer()], AddSubIssue: [{}] });
    const res = await call("POST", `${BASE}/7/sub-issues`, { subIssueId: "I_8" });
    expect(res.statusCode).toBe(204);
    expect(last("AddSubIssue")?.vars).toEqual({ issueId: "I_7", subIssueId: "I_8", replaceParent: false });
  });

  it("refuses an issue as its own sub-issue and a malformed id with 400", async () => {
    const { call, ops } = await start({ RepoInfo: [repoAnswer()], GetIssue: [issueAnswer()] });
    expect((await call("POST", `${BASE}/7/sub-issues`, { subIssueId: "I_7" })).statusCode).toBe(400);
    expect((await call("POST", `${BASE}/7/sub-issues`, { subIssueId: "not valid!" })).statusCode).toBe(400);
    expect(ops()).not.toContain("AddSubIssue");
  });

  it("maps a GitHub rejection of a sub-issue to 422", async () => {
    const { call } = await start({
      RepoInfo: [repoAnswer()],
      GetIssue: [issueAnswer()],
      AddSubIssue: [new GraphQLRequestError("UNPROCESSABLE", "Sub issue may only have one parent", 200)],
    });
    expect((await call("POST", `${BASE}/7/sub-issues`, { subIssueId: "I_8" })).statusCode).toBe(422);
  });

  it("removes a sub-issue", async () => {
    const { call, last } = await start({ GetIssue: [issueAnswer()], RemoveSubIssue: [{}] });
    expect((await call("DELETE", `${BASE}/7/sub-issues/I_8`)).statusCode).toBe(204);
    expect(last("RemoveSubIssue")?.vars).toEqual({ issueId: "I_7", subIssueId: "I_8" });
  });
});
