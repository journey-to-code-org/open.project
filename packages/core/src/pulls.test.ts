import { describe, expect, it, vi } from "vitest";
import { HeadMovedError, PullGateway, conclusionState, statusState } from "./pulls";
import { fakeGql, fakeRest } from "./testing";
import { GateFailedError, NotFoundError, type GraphQLFn } from "./types";
import { GitHubRequestError } from "./rest";

const NO_MORE = { hasNextPage: false, endCursor: null };

/** A pull request node shaped like the PullSummaryFields and PullDetailFields documents return. */
function pullNode(over: Record<string, unknown> = {}) {
  return {
    id: "PR_7",
    number: 7,
    title: "Add the thing",
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/x",
    baseRefName: "staging",
    headRefOid: "HEAD1",
    isCrossRepository: false,
    reviewDecision: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    updatedAt: "2026-11-01T00:00:00Z",
    author: { login: "mikey" },
    headRepository: { nameWithOwner: "o/r" },
    statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: NO_MORE, nodes: [] } },
    labels: { nodes: [{ id: "L1", name: "bug", color: "d73a4a", description: null }] },
    milestone: null,
    assignees: { nodes: [{ id: "U1", login: "mikey" }] },
    body: "The body",
    viewerDidAuthor: false,
    commits: { totalCount: 3 },
    repository: { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false },
    reviews: { nodes: [] },
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [] },
    reviewThreads: { nodes: [] },
    files: { pageInfo: NO_MORE, nodes: [] },
    projectItems: { nodes: [] },
    ...over,
  };
}

const context = (node: Record<string, unknown>) => ({ __typename: "CheckRun", ...node });

describe("PullGateway.list", () => {
  it("maps summaries, sends the filters, and clamps first to 100", async () => {
    const { fn, calls } = fakeGql({
      ListPulls: [
        {
          repository: {
            pullRequests: { nodes: [pullNode(), null], pageInfo: { hasNextPage: true, endCursor: "C1" } },
          },
        },
      ],
    });
    const page = await new PullGateway(fn).list("o", "r", { states: ["OPEN"], baseRef: "staging", first: 500, after: null });
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", states: ["OPEN"], baseRef: "staging", first: 100, after: null });
    expect(page.nextCursor).toBe("C1");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      number: 7,
      baseRef: "staging",
      headRef: "feat/x",
      headOid: "HEAD1",
      author: "mikey",
      headRepository: "o/r",
      checksState: "SUCCESS",
      labels: [{ id: "L1", name: "bug", color: "d73a4a", description: null }],
      assignees: [{ id: "U1", login: "mikey" }],
    });
  });

  it("returns no next cursor on the last page", async () => {
    const { fn } = fakeGql({ ListPulls: [{ repository: { pullRequests: { nodes: [], pageInfo: NO_MORE } } }] });
    const page = await new PullGateway(fn).list("o", "r", {});
    expect(page).toEqual({ items: [], nextCursor: null });
  });

  it("maps the rollup state onto the checks state", async () => {
    const cases: [string | null, string | null][] = [
      ["SUCCESS", "SUCCESS"],
      ["PENDING", "PENDING"],
      ["EXPECTED", "PENDING"],
      ["FAILURE", "FAILURE"],
      ["ERROR", "FAILURE"],
      [null, null],
    ];
    for (const [rollup, expected] of cases) {
      const { fn } = fakeGql({
        ListPulls: [
          {
            repository: {
              pullRequests: {
                nodes: [pullNode({ statusCheckRollup: rollup === null ? null : { state: rollup } })],
                pageInfo: NO_MORE,
              },
            },
          },
        ],
      });
      const page = await new PullGateway(fn).list("o", "r", {});
      expect(page.items[0]?.checksState).toBe(expected);
    }
  });

  it("raises NotFoundError when the repository is null", async () => {
    const { fn } = fakeGql({ ListPulls: [{ repository: null }] });
    await expect(new PullGateway(fn).list("o", "r", {})).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("check state mapping", () => {
  it("maps check conclusions: SUCCESS, SKIPPED and NEUTRAL pass, as for GitHub's required checks; the rest fail; none is pending", () => {
    expect(conclusionState("SUCCESS")).toBe("SUCCESS");
    expect(conclusionState("SKIPPED")).toBe("SUCCESS");
    expect(conclusionState("NEUTRAL")).toBe("SUCCESS");
    for (const c of ["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED", "STALE", "UNKNOWN_NEW"]) {
      expect(conclusionState(c)).toBe("FAILURE");
    }
    expect(conclusionState(null)).toBe("PENDING");
    expect(conclusionState(undefined)).toBe("PENDING");
  });

  it("maps commit status states", () => {
    expect(statusState("SUCCESS")).toBe("SUCCESS");
    expect(statusState("PENDING")).toBe("PENDING");
    expect(statusState("EXPECTED")).toBe("PENDING");
    expect(statusState("ERROR")).toBe("FAILURE");
    expect(statusState("FAILURE")).toBe("FAILURE");
  });
});

describe("PullGateway.get", () => {
  it("maps the detail, including threads, reviews, files and checks", async () => {
    const node = pullNode({
      reviews: { nodes: [{ id: "REV_PENDING" }] },
      reviewRequests: {
        nodes: [
          { requestedReviewer: { id: "U2", login: "reviewer" } },
          { requestedReviewer: {} },
          { requestedReviewer: null },
        ],
      },
      latestReviews: { nodes: [{ state: "COMMENTED", submittedAt: "2026-11-02T00:00:00Z", author: { login: "reviewer" } }] },
      reviewThreads: {
        nodes: [
          {
            id: "T1",
            path: "src/a.ts",
            line: 12,
            isResolved: false,
            isOutdated: true,
            diffSide: "LEFT",
            comments: {
              nodes: [{ id: "C1", body: "Nit", createdAt: "2026-11-02T00:00:00Z", url: "https://x/c1", author: { login: "reviewer" } }],
            },
          },
        ],
      },
      files: {
        pageInfo: NO_MORE,
        nodes: [{ path: "CHANGELOG.md", additions: 2, deletions: 0, changeType: "MODIFIED", viewerViewedState: "VIEWED" }],
      },
      statusCheckRollup: {
        state: "FAILURE",
        contexts: {
          pageInfo: NO_MORE,
          nodes: [
            context({ name: "Types, boundaries, unit and integration tests", conclusion: "SUCCESS", status: "COMPLETED", detailsUrl: "https://ci/1", checkSuite: { app: { databaseId: 15368 } } }),
            context({ name: "End-to-end tests", conclusion: "SKIPPED", status: "COMPLETED", detailsUrl: null, checkSuite: { app: { databaseId: 15368 } } }),
            context({ name: "Changelog gate", conclusion: "NEUTRAL", status: "COMPLETED", detailsUrl: null, checkSuite: { app: { databaseId: 15368 } } }),
            context({ name: "Deploy", conclusion: null, status: "IN_PROGRESS", detailsUrl: null, checkSuite: { app: null } }),
            { __typename: "StatusContext", context: "legacy/ci", state: "ERROR", targetUrl: "https://legacy" },
          ],
        },
      },
      projectItems: { nodes: [{ id: "PI1", project: { id: "P1", title: "Roadmap" } }] },
    });
    const { fn } = fakeGql({ GetPull: [{ repository: { pullRequest: node } }] });
    const detail = await new PullGateway(fn).get("o", "r", 7);

    expect(detail.body).toBe("The body");
    expect(detail.reviewRequests).toEqual([{ id: "U2", login: "reviewer" }]);
    expect(detail.latestReviews).toEqual([{ author: "reviewer", state: "COMMENTED", submittedAt: "2026-11-02T00:00:00Z" }]);
    expect(detail.threads).toEqual([
      {
        id: "T1",
        path: "src/a.ts",
        line: 12,
        side: "LEFT",
        resolved: false,
        outdated: true,
        comments: [{ id: "C1", author: "reviewer", body: "Nit", createdAt: "2026-11-02T00:00:00Z", url: "https://x/c1" }],
      },
    ]);
    expect(detail.viewerPendingReviewId).toBe("REV_PENDING");
    expect(detail.files).toEqual([{ path: "CHANGELOG.md", additions: 2, deletions: 0, changeType: "MODIFIED", viewed: "VIEWED" }]);
    expect(detail.checks.headOid).toBe("HEAD1");
    expect(detail.checks.checks).toEqual([
      { name: "Types, boundaries, unit and integration tests", kind: "CHECK_RUN", state: "SUCCESS", url: "https://ci/1", appId: 15368 },
      { name: "End-to-end tests", kind: "CHECK_RUN", state: "SUCCESS", url: null, appId: 15368 },
      { name: "Changelog gate", kind: "CHECK_RUN", state: "SUCCESS", url: null, appId: 15368 },
      { name: "Deploy", kind: "CHECK_RUN", state: "PENDING", url: null, appId: null },
      { name: "legacy/ci", kind: "STATUS", state: "FAILURE", url: "https://legacy", appId: null },
    ]);
    expect(detail.commits).toBe(3);
    expect(detail.projectItems).toEqual([{ id: "PI1", projectId: "P1", projectTitle: "Roadmap" }]);
    expect(detail.allowedMergeMethods).toEqual(["MERGE", "SQUASH"]);
    expect(detail.viewerDidAuthor).toBe(false);
  });

  it("carries GitHub's viewerDidAuthor on the detail", async () => {
    const { fn } = fakeGql({ GetPull: [{ repository: { pullRequest: pullNode({ viewerDidAuthor: true }) } }] });
    expect((await new PullGateway(fn).get("o", "r", 7)).viewerDidAuthor).toBe(true);
  });

  it("pages the changed files and the checks beyond the first page", async () => {
    const first = pullNode({
      files: { pageInfo: { hasNextPage: true, endCursor: "F1" }, nodes: [{ path: "a", additions: 1, deletions: 0, changeType: "ADDED", viewerViewedState: "UNVIEWED" }] },
      statusCheckRollup: {
        state: "SUCCESS",
        contexts: {
          pageInfo: { hasNextPage: true, endCursor: "K1" },
          nodes: [context({ name: "one", conclusion: "SUCCESS", checkSuite: { app: { databaseId: 1 } } })],
        },
      },
    });
    const { fn, calls } = fakeGql({
      GetPull: [{ repository: { pullRequest: first } }],
      PullFilesPage: [
        { node: { files: { pageInfo: NO_MORE, nodes: [{ path: "b", additions: 2, deletions: 2, changeType: "MODIFIED", viewerViewedState: "VIEWED" }] } } },
      ],
      PullChecksPage: [
        { node: { statusCheckRollup: { contexts: { pageInfo: NO_MORE, nodes: [context({ name: "two", conclusion: "FAILURE", checkSuite: { app: { databaseId: 1 } } })] } } } },
      ],
    });
    const detail = await new PullGateway(fn).get("o", "r", 7);
    expect(calls.map((c) => c.op)).toEqual(["GetPull", "PullFilesPage", "PullChecksPage"]);
    expect(calls[1]?.vars).toEqual({ id: "PR_7", after: "F1" });
    expect(calls[2]?.vars).toEqual({ id: "PR_7", after: "K1" });
    expect(detail.files.map((f) => f.path)).toEqual(["a", "b"]);
    expect(detail.checks.checks.map((c) => [c.name, c.state])).toEqual([
      ["one", "SUCCESS"],
      ["two", "FAILURE"],
    ]);
  });

  it("raises NotFoundError when the pull request is null, and passes GraphQL errors through", async () => {
    const missing = fakeGql({ GetPull: [{ repository: { pullRequest: null } }] });
    await expect(new PullGateway(missing.fn).get("o", "r", 9)).rejects.toBeInstanceOf(NotFoundError);

    const failing = vi.fn(async () => {
      throw new Error("Could not resolve");
    }) as unknown as GraphQLFn;
    await expect(new PullGateway(failing).get("o", "r", 9)).rejects.toThrow("Could not resolve");
  });
});

describe("PullGateway.getByNodeId", () => {
  it("maps a pull request node", async () => {
    const { fn, calls } = fakeGql({ GetPullById: [{ node: pullNode({ id: "PR_7" }) }] });
    const detail = await new PullGateway(fn).getByNodeId("PR_7");
    expect(calls[0]?.vars).toEqual({ id: "PR_7" });
    expect(detail?.number).toBe(7);
  });

  it("returns null for a missing node and for a node of another type", async () => {
    const missing = fakeGql({ GetPullById: [{ node: null }] });
    expect(await new PullGateway(missing.fn).getByNodeId("X")).toBeNull();
    const other = fakeGql({ GetPullById: [{ node: {} }] });
    expect(await new PullGateway(other.fn).getByNodeId("I_1")).toBeNull();
  });
});

describe("PullGateway.files (REST)", () => {
  it("maps each file with its patch, and sends the REST route and paging", async () => {
    const { fn: rest, calls } = fakeRest({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/files": [
        {
          data: [
            { filename: "CHANGELOG.md", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@" },
            { filename: "big.bin", status: "added", additions: 0, deletions: 0 },
          ],
        },
      ],
    });
    const files = await new PullGateway(fake(), rest).files("o", "r", 7, 2, 50);
    expect(calls[0]).toEqual({
      route: "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
      params: { owner: "o", repo: "r", pull_number: 7, page: 2, per_page: 50 },
    });
    expect(files).toEqual([
      { path: "CHANGELOG.md", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@" },
      { path: "big.bin", status: "added", additions: 0, deletions: 0, patch: null },
    ]);
  });

  it("clamps perPage to 100 and returns nothing past the 3,000 file cap without calling GitHub", async () => {
    const { fn: rest, calls } = fakeRest({
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/files": [{ data: [] }],
    });
    await new PullGateway(fake(), rest).files("o", "r", 7, 1, 500);
    expect(calls[0]?.params).toMatchObject({ per_page: 100 });

    const capped = fakeRest({});
    expect(await new PullGateway(fake(), capped.fn).files("o", "r", 7, 31, 100)).toEqual([]);
    expect(capped.calls).toHaveLength(0);
  });

  it("throws GitHubRequestError for a non-2xx status, and needs REST", async () => {
    const { fn: rest } = fakeRest({ "GET /repos/{owner}/{repo}/pulls/{pull_number}/files": [{ status: 500, data: [] }] });
    await expect(new PullGateway(fake(), rest).files("o", "r", 7, 1)).rejects.toBeInstanceOf(GitHubRequestError);
    await expect(new PullGateway(fake()).files("o", "r", 7, 1)).rejects.toThrow("REST is not available");
  });
});

describe("PullGateway.create", () => {
  it("sends the input, defaults the body and draft flag, and maps the new pull request", async () => {
    const { fn, calls } = fakeGql({ CreatePull: [{ createPullRequest: { pullRequest: pullNode({ number: 12 }) } }] });
    const created = await new PullGateway(fn).create("R1", { title: "Feature", baseRef: "staging", headRef: "feat/y" });
    expect(calls[0]?.vars).toEqual({
      input: { repositoryId: "R1", title: "Feature", body: "", baseRefName: "staging", headRefName: "feat/y", draft: false },
    });
    expect(created.number).toBe(12);
  });

  it("throws when GitHub returns no pull request", async () => {
    const { fn } = fakeGql({ CreatePull: [{ createPullRequest: null }] });
    await expect(new PullGateway(fn).create("R1", { title: "x", baseRef: "staging", headRef: "y" })).rejects.toThrow(
      "did not return the new pull request",
    );
  });
});

describe("PullGateway.createChangelogPr", () => {
  const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n- Old line\n\n## [1.0.0] - 2026-01-01\n\n- Shipped\n";
  const input = {
    repoId: "R1",
    owner: "o",
    name: "r",
    baseRef: "staging",
    branch: "feat/x",
    title: "feat: add the thing",
    body: "Changelog line for the feature",
    changelogFile: "CHANGELOG.md",
    line: "Add the thing",
  };

  function happyPath() {
    return fakeGql({
      ChangelogBaseOid: [{ repository: { ref: { target: { oid: "OID1" } } } }],
      ChangelogFileAtOid: [{ repository: { object: { file: { object: { text: CHANGELOG } } } } }],
      CreateRef: [{ createRef: { ref: { name: "refs/heads/feat/x" } } }],
      CreateCommitOnBranch: [{ createCommitOnBranch: { commit: { oid: "C2" } } }],
      CreatePull: [{ createPullRequest: { pullRequest: pullNode({ number: 9, headRefName: "feat/x" }) } }],
    });
  }

  it("runs the flow in order with the refs/heads prefix and expectedHeadOid, and opens the PR", async () => {
    const { fn, calls } = happyPath();
    const pr = await new PullGateway(fn).createChangelogPr(input);

    expect(calls.map((c) => c.op)).toEqual(["ChangelogBaseOid", "ChangelogFileAtOid", "CreateRef", "CreateCommitOnBranch", "CreatePull"]);
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", ref: "refs/heads/staging" });
    expect(calls[1]?.vars).toEqual({ owner: "o", name: "r", oid: "OID1", path: "CHANGELOG.md" });
    expect(calls[2]?.vars).toEqual({ input: { repositoryId: "R1", name: "refs/heads/feat/x", oid: "OID1" } });

    const commit = calls[3]?.vars?.input as {
      branch: unknown;
      message: { headline: string };
      fileChanges: { additions: { path: string; contents: string }[] };
      expectedHeadOid: string;
    };
    expect(commit.branch).toEqual({ repositoryNameWithOwner: "o/r", branchName: "feat/x" });
    expect(commit.message).toEqual({ headline: "feat: add the thing" });
    expect(commit.expectedHeadOid).toBe("OID1");
    expect(commit.fileChanges.additions[0]?.path).toBe("CHANGELOG.md");
    const written = Buffer.from(commit.fileChanges.additions[0]!.contents, "base64").toString("utf8");
    expect(written).toBe("# Changelog\n\n## [Unreleased]\n\n- Old line\n- Add the thing\n\n## [1.0.0] - 2026-01-01\n\n- Shipped\n");

    expect(pr.number).toBe(9);
  });

  it("refuses a missing changelog before any branch is created", async () => {
    const { fn, calls } = fakeGql({
      ChangelogBaseOid: [{ repository: { ref: { target: { oid: "OID1" } } } }],
      ChangelogFileAtOid: [{ repository: { object: { file: null } } }],
    });
    await expect(new PullGateway(fn).createChangelogPr(input)).rejects.toBeInstanceOf(NotFoundError);
    expect(calls.map((c) => c.op)).toEqual(["ChangelogBaseOid", "ChangelogFileAtOid"]);
  });

  it("refuses a changelog without an Unreleased heading before any branch is created", async () => {
    const { fn, calls } = fakeGql({
      ChangelogBaseOid: [{ repository: { ref: { target: { oid: "OID1" } } } }],
      ChangelogFileAtOid: [{ repository: { object: { file: { object: { text: "# Changelog\n\n## [1.0.0]\n" } } } } }],
    });
    const error = await new PullGateway(fn).createChangelogPr(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GateFailedError);
    expect((error as GateFailedError).gate).toBe("changelog");
    expect(calls.map((c) => c.op)).toEqual(["ChangelogBaseOid", "ChangelogFileAtOid"]);
  });

  it("refuses a line with a line break, and a base branch that does not exist", async () => {
    const multi = happyPath();
    await expect(new PullGateway(multi.fn).createChangelogPr({ ...input, line: "one\ntwo" })).rejects.toBeInstanceOf(GateFailedError);
    expect(multi.calls.map((c) => c.op)).not.toContain("CreateRef");

    const noBase = fakeGql({ ChangelogBaseOid: [{ repository: { ref: null } }] });
    await expect(new PullGateway(noBase.fn).createChangelogPr(input)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("reviews and threads", () => {
  it("submits the viewer's pending review when one exists", async () => {
    const { fn, calls } = fakeGql({
      PendingReview: [{ node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [{ id: "REV1" }] } } }],
      SubmitReview: [{ submitPullRequestReview: { pullRequestReview: { id: "REV1", state: "APPROVED" } } }],
    });
    await new PullGateway(fn).submitReview("PR_7", { event: "APPROVE" });
    expect(calls.map((c) => c.op)).toEqual(["PendingReview", "SubmitReview"]);
    expect(calls[1]?.vars).toEqual({ input: { pullRequestReviewId: "REV1", event: "APPROVE" } });
  });

  it("posts a new review with the body when no review is pending", async () => {
    const { fn, calls } = fakeGql({
      PendingReview: [{ node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [] } } }],
      AddReview: [{ addPullRequestReview: { pullRequestReview: { id: "REV2", state: "COMMENTED" } } }],
    });
    await new PullGateway(fn).submitReview("PR_7", { event: "COMMENT", body: "Looks fine" });
    expect(calls[1]?.vars).toEqual({ input: { pullRequestId: "PR_7", event: "COMMENT", body: "Looks fine" } });
  });

  it("refuses to approve a pull request the viewer wrote, with no review sent", async () => {
    const { fn, calls } = fakeGql({
      PendingReview: [{ node: { id: "PR_7", viewerDidAuthor: true, reviews: { nodes: [] } } }],
    });
    const error = await new PullGateway(fn).submitReview("PR_7", { event: "APPROVE" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GateFailedError);
    expect((error as GateFailedError).gate).toBe("self-approval");
    expect(calls.map((c) => c.op)).toEqual(["PendingReview"]);
  });

  it("adds a thread to the pending review, creating that review first when there is none", async () => {
    const { fn, calls } = fakeGql({
      PendingReview: [{ node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [] } } }],
      AddReview: [{ addPullRequestReview: { pullRequestReview: { id: "REV3", state: "PENDING" } } }],
      AddThread: [{ addPullRequestReviewThread: { thread: { id: "T9" } } }],
    });
    await new PullGateway(fn).addThread("PR_7", { path: "src/a.ts", line: 4, side: "RIGHT", body: "Why?" });
    expect(calls.map((c) => c.op)).toEqual(["PendingReview", "AddReview", "AddThread"]);
    expect(calls[1]?.vars).toEqual({ input: { pullRequestId: "PR_7" } });
    expect(calls[2]?.vars).toEqual({
      input: { pullRequestReviewId: "REV3", path: "src/a.ts", line: 4, side: "RIGHT", body: "Why?" },
    });
  });

  it("reuses an existing pending review for a thread", async () => {
    const { fn, calls } = fakeGql({
      PendingReview: [{ node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [{ id: "REV4" }] } } }],
      AddThread: [{ addPullRequestReviewThread: { thread: { id: "T10" } } }],
    });
    await new PullGateway(fn).addThread("PR_7", { path: "a", line: 1, side: "LEFT", body: "x" });
    expect(calls.map((c) => c.op)).toEqual(["PendingReview", "AddThread"]);
    expect(calls[1]?.vars).toMatchObject({ input: { pullRequestReviewId: "REV4" } });
  });

  it("replies, and resolves or unresolves a thread", async () => {
    const { fn, calls } = fakeGql({
      ReplyThread: [{ addPullRequestReviewThreadReply: { comment: { id: "C5" } } }],
      ResolveThread: [{ resolveReviewThread: { thread: { id: "T1", isResolved: true } } }],
      UnresolveThread: [{ unresolveReviewThread: { thread: { id: "T1", isResolved: false } } }],
    });
    const gw = new PullGateway(fn);
    await gw.replyToThread("T1", "Done");
    await gw.setThreadResolved("T1", true);
    await gw.setThreadResolved("T1", false);
    expect(calls.map((c) => [c.op, c.vars])).toEqual([
      ["ReplyThread", { input: { pullRequestReviewThreadId: "T1", body: "Done" } }],
      ["ResolveThread", { input: { threadId: "T1" } }],
      ["UnresolveThread", { input: { threadId: "T1" } }],
    ]);
  });
});

describe("pull request state writes", () => {
  it("requests reviewers with union true so existing requests stay", async () => {
    const { fn, calls } = fakeGql({ RequestReviews: [{ requestReviews: { pullRequest: { id: "PR_7" } } }] });
    const gw = new PullGateway(fn);
    await gw.requestReviewers("PR_7", ["U2", "U3"]);
    expect(calls[0]?.vars).toEqual({ input: { pullRequestId: "PR_7", userIds: ["U2", "U3"], union: true } });
  });

  it("refuses an empty reviewer list before any write", async () => {
    const { fn, calls } = fakeGql({});
    await expect(new PullGateway(fn).requestReviewers("PR_7", [])).rejects.toThrow("No reviewers");
    expect(calls).toHaveLength(0);
  });

  it("toggles draft, updates the branch with expectedHeadOid, and closes or reopens", async () => {
    const { fn, calls } = fakeGql({
      ConvertToDraft: [{ convertPullRequestToDraft: { pullRequest: { id: "PR_7", isDraft: true } } }],
      MarkReady: [{ markPullRequestReadyForReview: { pullRequest: { id: "PR_7", isDraft: false } } }],
      UpdateBranch: [{ updatePullRequestBranch: { pullRequest: { id: "PR_7" } } }],
      ClosePull: [{ closePullRequest: { pullRequest: { id: "PR_7", state: "CLOSED" } } }],
      ReopenPull: [{ reopenPullRequest: { pullRequest: { id: "PR_7", state: "OPEN" } } }],
    });
    const gw = new PullGateway(fn);
    await gw.setDraft("PR_7", true);
    await gw.setDraft("PR_7", false);
    await gw.updateBranch("PR_7", "HEAD1");
    await gw.setState("PR_7", "CLOSED");
    await gw.setState("PR_7", "OPEN");
    expect(calls.map((c) => c.op)).toEqual(["ConvertToDraft", "MarkReady", "UpdateBranch", "ClosePull", "ReopenPull"]);
    expect(calls[2]?.vars).toEqual({ input: { pullRequestId: "PR_7", expectedHeadOid: "HEAD1" } });
  });
});

describe("PullGateway.updateMeta (D46)", () => {
  it("replaces labels and sets or clears the milestone, sending only the keys given", async () => {
    const { fn, calls } = fakeGql({
      UpdatePullMeta: [
        { updatePullRequest: { pullRequest: { id: "PR_7" } } },
        { updatePullRequest: { pullRequest: { id: "PR_7" } } },
        { updatePullRequest: { pullRequest: { id: "PR_7" } } },
      ],
    });
    const gw = new PullGateway(fn);
    await gw.updateMeta("PR_7", { labelIds: ["L1", "L2"] });
    await gw.updateMeta("PR_7", { milestoneId: "M1" });
    await gw.updateMeta("PR_7", { labelIds: [], milestoneId: null });
    expect(calls.map((c) => c.vars)).toEqual([
      { input: { pullRequestId: "PR_7", labelIds: ["L1", "L2"] } },
      { input: { pullRequestId: "PR_7", milestoneId: "M1" } },
      { input: { pullRequestId: "PR_7", labelIds: [], milestoneId: null } },
    ]);
  });

  it("refuses a change with nothing in it before any call", async () => {
    const { fn, calls } = fakeGql({});
    await expect(new PullGateway(fn).updateMeta("PR_7", {})).rejects.toThrow("labelIds or milestoneId");
    expect(calls).toHaveLength(0);
  });
});

describe("PullGateway.merge", () => {
  it("sends the method, expectedHeadOid and headline, and returns mergedAt", async () => {
    const { fn, calls } = fakeGql({
      MergePull: [{ mergePullRequest: { pullRequest: { id: "PR_7", state: "MERGED", mergedAt: "2026-11-29T10:00:00Z" } } }],
    });
    const result = await new PullGateway(fn).merge("PR_7", { method: "SQUASH", expectedHeadOid: "HEAD1", commitHeadline: "feat: x" });
    expect(calls[0]?.vars).toEqual({
      input: { pullRequestId: "PR_7", mergeMethod: "SQUASH", expectedHeadOid: "HEAD1", commitHeadline: "feat: x" },
    });
    expect(result).toEqual({ mergedAt: "2026-11-29T10:00:00Z" });
  });

  it("raises HeadMovedError when GitHub reports the head moved, and rethrows other errors", async () => {
    const moved = vi.fn(async () => {
      throw new Error("Head branch was modified. Review and try the merge again.");
    }) as unknown as GraphQLFn;
    await expect(new PullGateway(moved).merge("PR_7", { method: "MERGE", expectedHeadOid: "OLD" })).rejects.toBeInstanceOf(HeadMovedError);

    const other = vi.fn(async () => {
      throw new Error("Something else");
    }) as unknown as GraphQLFn;
    await expect(new PullGateway(other).merge("PR_7", { method: "MERGE", expectedHeadOid: "OLD" })).rejects.toThrow("Something else");
  });
});

describe("findOpen, itemsFor", () => {
  it("finds the open pull request for a base and head, or null", async () => {
    const found = fakeGql({ FindOpenPull: [{ repository: { pullRequests: { nodes: [pullNode({ number: 21 })] } } }] });
    const pr = await new PullGateway(found.fn).findOpen("o", "r", "main", "staging");
    expect(found.calls[0]?.vars).toEqual({ owner: "o", name: "r", baseRef: "main", headRef: "staging" });
    expect(pr?.number).toBe(21);

    const none = fakeGql({ FindOpenPull: [{ repository: { pullRequests: { nodes: [] } } }] });
    expect(await new PullGateway(none.fn).findOpen("o", "r", "main", "staging")).toBeNull();

    const missing = fakeGql({ FindOpenPull: [{ repository: null }] });
    await expect(new PullGateway(missing.fn).findOpen("o", "r", "main", "staging")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("maps project items for a pull request, and returns none for a missing node", async () => {
    const items = fakeGql({
      PullProjectItems: [
        { node: { projectItems: { nodes: [{ id: "PI1", project: { id: "P1" } }, null] } } },
        { node: null },
      ],
    });
    expect(await new PullGateway(items.fn).itemsFor("PR_7")).toEqual([{ id: "PI1", projectId: "P1" }]);
    expect(await new PullGateway(items.fn).itemsFor("PR_missing")).toEqual([]);
  });
});

describe("regressions (GitHub review findings)", () => {
  it("findOpen skips a fork PR whose branch is also named staging, and pages to this repository's PR", async () => {
    const fork = pullNode({ number: 31, isCrossRepository: true, headRepository: { nameWithOwner: "outsider/r" }, headRefName: "staging" });
    const forkSameName = pullNode({ number: 32, isCrossRepository: false, headRepository: { nameWithOwner: "outsider/r" }, headRefName: "staging" });
    const own = pullNode({ number: 40, isCrossRepository: false, headRepository: { nameWithOwner: "O/R" }, headRefName: "staging" });
    const { fn, calls } = fakeGql({
      FindOpenPull: [
        { repository: { pullRequests: { nodes: [fork, forkSameName], pageInfo: { hasNextPage: true, endCursor: "P1" } } } },
        { repository: { pullRequests: { nodes: [own], pageInfo: NO_MORE } } },
      ],
    });
    const pr = await new PullGateway(fn).findOpen("o", "r", "main", "staging");
    expect(pr?.number).toBe(40);
    expect(calls[1]?.vars).toEqual({ owner: "o", name: "r", baseRef: "main", headRef: "staging", after: "P1" });
  });

  it("findOpen answers null when only fork PRs are open", async () => {
    const fork = pullNode({ number: 31, isCrossRepository: true, headRepository: { nameWithOwner: "outsider/r" } });
    const { fn } = fakeGql({ FindOpenPull: [{ repository: { pullRequests: { nodes: [fork], pageInfo: NO_MORE } } }] });
    expect(await new PullGateway(fn).findOpen("o", "r", "main", "staging")).toBeNull();
  });

  it("getByNodeId answers null for GitHub's NOT_FOUND error on a deleted or unreadable node, and rethrows others", async () => {
    const notFound = vi.fn(async () => {
      throw new NotFoundError("GitHub resource");
    }) as unknown as GraphQLFn;
    expect(await new PullGateway(notFound).getByNodeId("PR_gone")).toBeNull();
    const other = vi.fn(async () => {
      throw new GitHubRequestError(502, "GitHub is unavailable");
    }) as unknown as GraphQLFn;
    await expect(new PullGateway(other).getByNodeId("PR_7")).rejects.toBeInstanceOf(GitHubRequestError);
  });

  it("createChangelogPr refuses a truncated CHANGELOG before any branch or commit is made", async () => {
    const { fn, calls } = fakeGql({
      ChangelogBaseOid: [{ repository: { ref: { target: { oid: "OID1" } } } }],
      ChangelogFileAtOid: [{ repository: { object: { file: { object: { text: "# Changelog\n\n## [Unreleased]\n\n- cut", isTruncated: true } } } } }],
    });
    const input = {
      repoId: "R1",
      owner: "o",
      name: "r",
      baseRef: "staging",
      branch: "feat/x",
      title: "feat: x",
      body: "",
      changelogFile: "CHANGELOG.md",
      line: "Add x",
    };
    const error = await new PullGateway(fn).createChangelogPr(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GateFailedError);
    expect((error as GateFailedError).gate).toBe("changelog");
    expect(calls.map((c) => c.op)).toEqual(["ChangelogBaseOid", "ChangelogFileAtOid"]);
  });

  it("submitReview sends the head the reviewer saw as commitOID", async () => {
    const { fn, calls } = fakeGql({
      PendingReview: [{ node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [] } } }],
      AddReview: [{ addPullRequestReview: { pullRequestReview: { id: "REV2", state: "APPROVED" } } }],
    });
    await new PullGateway(fn).submitReview("PR_7", { event: "APPROVE", expectedHeadOid: "HEAD1" });
    expect(calls[1]?.vars).toEqual({ input: { pullRequestId: "PR_7", event: "APPROVE", commitOID: "HEAD1" } });
  });

  it("addThread starts the pending review on the head the reviewer saw", async () => {
    const { fn, calls } = fakeGql({
      PendingReview: [{ node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [] } } }],
      AddReview: [{ addPullRequestReview: { pullRequestReview: { id: "REV3", state: "PENDING" } } }],
      AddThread: [{ addPullRequestReviewThread: { thread: { id: "T9" } } }],
    });
    await new PullGateway(fn).addThread("PR_7", { path: "a", line: 1, side: "RIGHT", body: "x", expectedHeadOid: "HEAD1" });
    expect(calls[1]?.vars).toEqual({ input: { pullRequestId: "PR_7", commitOID: "HEAD1" } });
    expect(calls[2]?.vars).toEqual({ input: { pullRequestReviewId: "REV3", path: "a", line: 1, side: "RIGHT", body: "x" } });
  });

  it("pages review threads past the first 100, and each thread's comments past the first 50", async () => {
    const comment = (id: string) => ({ id, body: id, createdAt: "2026-11-02T00:00:00Z", url: null, author: null });
    const thread = (id: string, comments: unknown) => ({ id, path: "a", line: 1, isResolved: false, isOutdated: false, diffSide: "RIGHT", comments });
    const first = pullNode({
      reviewThreads: {
        pageInfo: { hasNextPage: true, endCursor: "T_CUR" },
        nodes: [thread("T1", { pageInfo: { hasNextPage: true, endCursor: "C_CUR" }, nodes: [comment("C1")] })],
      },
    });
    const { fn, calls } = fakeGql({
      GetPull: [{ repository: { pullRequest: first } }],
      PullThreadsPage: [{ node: { reviewThreads: { pageInfo: NO_MORE, nodes: [thread("T101", { pageInfo: NO_MORE, nodes: [comment("C9")] })] } } }],
      ThreadCommentsPage: [{ node: { comments: { pageInfo: NO_MORE, nodes: [comment("C2")] } } }],
    });
    const detail = await new PullGateway(fn).get("o", "r", 7);
    expect(calls.find((c) => c.op === "PullThreadsPage")?.vars).toEqual({ id: "PR_7", after: "T_CUR" });
    expect(calls.find((c) => c.op === "ThreadCommentsPage")?.vars).toEqual({ id: "T1", after: "C_CUR" });
    expect(detail.threads.map((t) => [t.id, t.comments.map((c) => c.id)])).toEqual([
      ["T1", ["C1", "C2"]],
      ["T101", ["C9"]],
    ]);
  });

  it("updateBranch raises HeadMovedError when GitHub rejects a stale expectedHeadOid, and rethrows other errors", async () => {
    const moved = vi.fn(async () => {
      throw new Error("Expected head oid did not match the head of the pull request");
    }) as unknown as GraphQLFn;
    await expect(new PullGateway(moved).updateBranch("PR_7", "OLD")).rejects.toBeInstanceOf(HeadMovedError);
    const other = vi.fn(async () => {
      throw new Error("Something else");
    }) as unknown as GraphQLFn;
    await expect(new PullGateway(other).updateBranch("PR_7", "OLD")).rejects.toThrow("Something else");
  });
});

/** A GraphQL function that is never called; for REST-only tests. */
function fake(): GraphQLFn {
  return (async () => {
    throw new Error("GraphQL is not used here");
  }) as unknown as GraphQLFn;
}
