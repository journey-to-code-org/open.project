import { describe, expect, it } from "vitest";
import { GraphQLRequestError } from "./graphql";
import { createActingGateways } from "./gateways";
import { IssueGateway } from "./issues";
import { GET_ISSUE, GET_ISSUE_BY_ID, LIST_ISSUES } from "./issues-queries";
import { fakeGql, fakeRest } from "./testing";
import { AssigneeConflictError, NotFoundError } from "./types";

const label = { id: "L1", name: "bug", color: "d73a4a", description: "Broken" };

const rawSummary = (number: number, overrides: Record<string, unknown> = {}) => ({
  id: `I_${number}`,
  number,
  title: `Issue ${number}`,
  state: "OPEN",
  url: `https://github.com/o/r/issues/${number}`,
  closedAt: null,
  updatedAt: "2026-11-20T10:00:00Z",
  labels: { nodes: [label] },
  milestone: { number: 2, title: "v1" },
  assignees: { totalCount: 1, nodes: [{ id: "U1", login: "mnich" }] },
  ...overrides,
});

describe("IssueGateway.list", () => {
  it("sends only the filters the caller set, and maps summaries with a next cursor", async () => {
    const { fn, calls } = fakeGql({
      ListIssues: [
        {
          repository: {
            issues: {
              nodes: [rawSummary(1), null],
              pageInfo: { hasNextPage: true, endCursor: "cur-1" },
            },
          },
        },
      ],
    });
    const page = await new IssueGateway(fn).list("o", "r", { states: ["OPEN"], labels: ["bug"], milestoneNumber: "2" });
    expect(calls[0]?.vars).toEqual({
      owner: "o",
      name: "r",
      first: 25,
      after: null,
      states: ["OPEN"],
      filterBy: { labels: ["bug"], milestoneNumber: "2" },
    });
    expect(page.nextCursor).toBe("cur-1");
    expect(page.items).toEqual([
      {
        id: "I_1",
        number: 1,
        title: "Issue 1",
        state: "OPEN",
        url: "https://github.com/o/r/issues/1",
        labels: [label],
        milestone: { number: 2, title: "v1" },
        assignees: [{ id: "U1", login: "mnich" }],
        updatedAt: "2026-11-20T10:00:00Z",
        closedAt: null,
      },
    ]);
  });

  it("sends a null filter when nothing is filtered, so GitHub does not treat an unset filter as 'no assignee'", async () => {
    const { fn, calls } = fakeGql({
      ListIssues: [{ repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }],
    });
    const page = await new IssueGateway(fn).list("o", "r", {});
    expect(calls[0]?.vars?.filterBy).toBeNull();
    expect(page.nextCursor).toBeNull();
  });

  it("sends an assignee filter only when one is given, and caps the page size at 100", async () => {
    const { fn, calls } = fakeGql({
      ListIssues: [{ repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }],
    });
    await new IssueGateway(fn).list("o", "r", { assignee: "mnich", first: 500, after: "c9" });
    expect(calls[0]?.vars).toMatchObject({ first: 100, after: "c9", filterBy: { assignee: "mnich" } });
    expect(calls[0]?.vars?.filterBy).not.toHaveProperty("labels");
    expect(calls[0]?.vars?.filterBy).not.toHaveProperty("milestoneNumber");
  });

  it("throws NotFoundError for a repository the viewer cannot read", async () => {
    const { fn } = fakeGql({ ListIssues: [{ repository: null }] });
    await expect(new IssueGateway(fn).list("o", "r", {})).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("IssueGateway.get and getByNodeId", () => {
  const rawDetail = {
    ...rawSummary(5),
    body: "Steps to reproduce",
    author: { login: "reporter" },
    parent: { number: 1, title: "Epic" },
    subIssues: { nodes: [rawSummary(6, { state: "CLOSED", closedAt: "2026-11-21T00:00:00Z" }), null] },
    subIssuesSummary: { completed: 1, total: 2 },
    projectItems: { nodes: [{ id: "PVTI_1", project: { id: "PVT_1", title: "Roadmap" } }, null] },
  };

  it("maps an issue with its parent, sub-issues, progress and project items", async () => {
    const { fn, calls } = fakeGql({ GetIssue: [{ repository: { issue: rawDetail } }] });
    const issue = await new IssueGateway(fn).get("o", "r", 5);
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", number: 5 });
    expect(issue.body).toBe("Steps to reproduce");
    expect(issue.author).toBe("reporter");
    expect(issue.parent).toEqual({ number: 1, title: "Epic" });
    expect(issue.subIssues.map((s) => [s.number, s.state])).toEqual([[6, "CLOSED"]]);
    expect(issue.subIssuesCompleted).toBe(1);
    expect(issue.subIssuesTotal).toBe(2);
    expect(issue.projectItems).toEqual([{ id: "PVTI_1", projectId: "PVT_1", projectTitle: "Roadmap" }]);
  });

  it("throws NotFoundError when the issue number does not exist or is unreadable", async () => {
    const { fn } = fakeGql({ GetIssue: [{ repository: { issue: null } }] });
    await expect(new IssueGateway(fn).get("o", "r", 404)).rejects.toThrow(NotFoundError);
  });

  it("returns the issue for a node id, and null for a node that is not an issue or is hidden", async () => {
    const { fn, calls } = fakeGql({
      GetIssueById: [{ node: rawDetail }, { node: {} }, { node: null }],
    });
    const gw = new IssueGateway(fn);
    const found = await gw.getByNodeId("I_5");
    expect(calls[0]?.vars).toEqual({ id: "I_5" });
    expect(found?.number).toBe(5);
    expect(await gw.getByNodeId("PR_1")).toBeNull();
    expect(await gw.getByNodeId("I_hidden")).toBeNull();
  });

  it("returns null when GitHub answers a deleted or unreadable node id with a NOT_FOUND error", async () => {
    // GitHub sends {node: null} plus a NOT_FOUND error; Octokit throws, and mapGraphQLErrors makes it NotFoundError.
    const raw = fakeGql({ GetIssueById: [new GraphQLRequestError("NOT_FOUND", "Could not resolve to a node with the global id of 'I_gone'", 200)] });
    const throwing = (async (q: string, v?: Record<string, unknown>) => {
      const out = await raw.fn(q, v);
      if (out instanceof Error) throw out;
      return out;
    }) as typeof raw.fn;
    expect(await createActingGateways({ gql: throwing, rest: fakeRest({}).fn }).issues.getByNodeId("I_gone")).toBeNull();
    // Other errors still surface.
    const failing = (async () => {
      throw new GraphQLRequestError("FORBIDDEN", "no", 200);
    }) as unknown as typeof raw.fn;
    await expect(createActingGateways({ gql: failing, rest: fakeRest({}).fn }).issues.getByNodeId("I_5")).rejects.toThrow();
  });
});

describe("label reads", () => {
  it("reads up to 100 labels per issue, GitHub's limit, so a labelIds replacement never drops unseen labels", () => {
    for (const doc of [LIST_ISSUES, GET_ISSUE, GET_ISSUE_BY_ID]) {
      expect(doc).toMatch(/labels\(first: 100\)/);
      expect(doc).not.toMatch(/labels\(first: 20\)/);
    }
  });
});

describe("IssueGateway writes", () => {
  it("creates an issue with only the fields given, including a parent", async () => {
    const { fn, calls } = fakeGql({ CreateIssue: [{ createIssue: { issue: rawSummary(9) } }] });
    const issue = await new IssueGateway(fn).create("R_1", { title: "New", parentIssueId: "I_1", milestoneId: null });
    expect(calls[0]?.vars).toEqual({ input: { repositoryId: "R_1", title: "New", parentIssueId: "I_1", milestoneId: null } });
    expect(Object.keys(calls[0]?.vars?.input as object)).not.toContain("body");
    expect(issue.number).toBe(9);
  });

  it("adds the new issue to boards in the same call (projectV2Ids), and sends none for an empty list", async () => {
    const { fn, calls } = fakeGql({ CreateIssue: [{ createIssue: { issue: rawSummary(9) } }, { createIssue: { issue: rawSummary(10) } }] });
    const gw = new IssueGateway(fn);
    await gw.create("R_1", { title: "New", projectV2Ids: ["PVT_1", "PVT_2"] });
    expect(calls[0]?.vars).toEqual({ input: { repositoryId: "R_1", title: "New", projectV2Ids: ["PVT_1", "PVT_2"] } });
    await gw.create("R_1", { title: "New", projectV2Ids: [] });
    expect(Object.keys(calls[1]?.vars?.input as object)).not.toContain("projectV2Ids");
  });

  it("updates only the fields given, with labelIds replacing the set and a null milestone clearing it", async () => {
    const { fn, calls } = fakeGql({ UpdateIssue: [{ updateIssue: { issue: { id: "I_5" } } }] });
    await new IssueGateway(fn).update("I_5", { state: "CLOSED", labelIds: ["L1", "L2"], milestoneId: null });
    expect(calls[0]?.vars).toEqual({ input: { id: "I_5", state: "CLOSED", labelIds: ["L1", "L2"], milestoneId: null } });
  });
});

describe("IssueGateway.setAssignees", () => {
  it("replaces the assignees when the current list matches the expected one, ignoring order", async () => {
    const { fn, calls } = fakeGql({
      IssueAssignees: [{ node: { assignees: { totalCount: 2, nodes: [{ id: "U2" }, { id: "U1" }] } } }],
      ReplaceActors: [{ replaceActorsForAssignable: { clientMutationId: null } }],
    });
    await new IssueGateway(fn).setAssignees("I_5", ["U3"], ["U1", "U2"]);
    expect(calls.map((c) => c.op)).toEqual(["IssueAssignees", "ReplaceActors"]);
    expect(calls[1]?.vars).toEqual({ assignableId: "I_5", actorIds: ["U3"] });
  });

  it("raises AssigneeConflictError and writes nothing when the list changed", async () => {
    const { fn, calls } = fakeGql({
      IssueAssignees: [{ node: { assignees: { totalCount: 1, nodes: [{ id: "U9" }] } } }],
    });
    await expect(new IssueGateway(fn).setAssignees("I_5", ["U1"], ["U1"])).rejects.toBeInstanceOf(AssigneeConflictError);
    expect(calls.map((c) => c.op)).toEqual(["IssueAssignees"]);
  });

  it("refuses when the current list is longer than one page, because it cannot be checked", async () => {
    const { fn, calls } = fakeGql({
      IssueAssignees: [{ node: { assignees: { totalCount: 60, nodes: [{ id: "U1" }] } } }],
    });
    await expect(new IssueGateway(fn).setAssignees("I_5", [], ["U1"])).rejects.toThrow(/longer than one page/);
    expect(calls).toHaveLength(1);
  });

  it("throws NotFoundError when the node is not an issue", async () => {
    const { fn } = fakeGql({ IssueAssignees: [{ node: {} }] });
    await expect(new IssueGateway(fn).setAssignees("PR_1", [], [])).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("IssueGateway comments and sub-issues", () => {
  it("lists comments for an issue node", async () => {
    const { fn, calls } = fakeGql({
      IssueComments: [
        {
          node: {
            comments: {
              nodes: [
                { id: "C1", author: { login: "mnich" }, body: "Looks good", createdAt: "2026-11-20T10:00:00Z", url: "u1" },
                { id: "C2", author: null, body: "Ghost", createdAt: "2026-11-21T10:00:00Z", url: null },
                null,
              ],
            },
          },
        },
      ],
    });
    const comments = await new IssueGateway(fn).comments("I_5", 20);
    expect(calls[0]?.vars).toEqual({ id: "I_5", first: 20 });
    expect(comments).toEqual([
      { id: "C1", author: "mnich", body: "Looks good", createdAt: "2026-11-20T10:00:00Z", url: "u1" },
      { id: "C2", author: null, body: "Ghost", createdAt: "2026-11-21T10:00:00Z", url: null },
    ]);
  });

  it("pages comments to the newest, so a long issue's latest comments are not cut off", async () => {
    const c = (id: string) => ({ id, author: null, body: id, createdAt: "2026-11-20T10:00:00Z", url: null });
    const { fn, calls } = fakeGql({
      IssueComments: [
        { node: { comments: { nodes: [c("C1"), c("C2")], pageInfo: { hasNextPage: true, endCursor: "K1" } } } },
        { node: { comments: { nodes: [c("C3")], pageInfo: { hasNextPage: false, endCursor: "K2" } } } },
      ],
    });
    const comments = await new IssueGateway(fn).comments("I_5", 2);
    expect(comments.map((x) => x.id)).toEqual(["C1", "C2", "C3"]);
    expect(calls.map((x) => x.vars)).toEqual([
      { id: "I_5", first: 2 },
      { id: "I_5", first: 2, after: "K1" },
    ]);
  });

  it("throws NotFoundError when listing comments for a node that is not an issue", async () => {
    const { fn } = fakeGql({ IssueComments: [{ node: null }] });
    await expect(new IssueGateway(fn).comments("X")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("adds a comment and returns it", async () => {
    const { fn, calls } = fakeGql({
      AddComment: [
        {
          addComment: {
            commentEdge: { node: { id: "C9", author: { login: "mnich" }, body: "Thanks", createdAt: "2026-11-22T00:00:00Z", url: "u9" } },
          },
        },
      ],
    });
    const comment = await new IssueGateway(fn).addComment("I_5", "Thanks");
    expect(calls[0]?.vars).toEqual({ subjectId: "I_5", body: "Thanks" });
    expect(comment).toEqual({ id: "C9", author: "mnich", body: "Thanks", createdAt: "2026-11-22T00:00:00Z", url: "u9" });
  });

  it("fails when GitHub returns no comment", async () => {
    const { fn } = fakeGql({ AddComment: [{ addComment: { commentEdge: null } }] });
    await expect(new IssueGateway(fn).addComment("I_5", "x")).rejects.toThrow("did not return the new comment");
  });

  it("adds a sub-issue with replaceParent defaulting to false, and removes one by both ids", async () => {
    const { fn, calls } = fakeGql({
      AddSubIssue: [{ addSubIssue: { issue: { id: "I_1" } } }, { addSubIssue: { issue: { id: "I_1" } } }],
      RemoveSubIssue: [{ removeSubIssue: { issue: { id: "I_1" } } }],
    });
    const gw = new IssueGateway(fn);
    await gw.addSubIssue("I_1", "I_6");
    await gw.addSubIssue("I_1", "I_7", true);
    await gw.removeSubIssue("I_1", "I_6");
    expect(calls[0]?.vars).toEqual({ issueId: "I_1", subIssueId: "I_6", replaceParent: false });
    expect(calls[1]?.vars).toEqual({ issueId: "I_1", subIssueId: "I_7", replaceParent: true });
    expect(calls[2]?.vars).toEqual({ issueId: "I_1", subIssueId: "I_6" });
  });
});

describe("IssueGateway.findCreatedWithMarker (intake resend recovery)", () => {
  it("asks for the person's issues since the time given, and matches on the marker in the body", async () => {
    const node = (number: number, body: string, createdAt = "2026-12-04T05:00:00Z") => ({ number, url: `https://github.com/o/r/issues/${number}`, body, createdAt });
    const { fn, calls } = fakeGql({
      RecentIssuesBy: [
        { repository: { issues: { nodes: [node(3, "nothing"), null, node(2, "text\n\n<!-- open-project-request abc -->")] } } },
        { repository: { issues: { nodes: [node(4, "<!-- open-project-request abc -->", "2026-12-01T00:00:00Z")] } } },
        { repository: null },
      ],
    });
    const gw = new IssueGateway(fn);
    const since = "2026-12-03T06:00:00.000Z";
    expect(await gw.findCreatedWithMarker("o", "r", "mikey", since, "<!-- open-project-request abc -->")).toEqual({ number: 2, url: "https://github.com/o/r/issues/2" });
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", createdBy: "mikey", since, first: 50 });
    // An issue created before `since` does not count, even when its body carries the marker.
    expect(await gw.findCreatedWithMarker("o", "r", "mikey", since, "<!-- open-project-request abc -->")).toBeNull();
    await expect(gw.findCreatedWithMarker("o", "r", "mikey", since, "x")).rejects.toThrow(/not found/);
  });
});
