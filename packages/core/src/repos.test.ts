import { describe, expect, it } from "vitest";
import { GitHubRequestError } from "./rest";
import { RepoGateway } from "./repos";
import { READ_INTAKE_TEMPLATES } from "./repos-queries";
import { fakeGql, fakeRest } from "./testing";
import { NotFoundError } from "./types";

const rawRepo = {
  id: "R_1",
  name: "potomac-hq",
  nameWithOwner: "Potomac-Solutions/potomac-hq",
  owner: { login: "Potomac-Solutions" },
  visibility: "PUBLIC",
  isArchived: false,
  viewerPermission: "WRITE",
  hasDiscussionsEnabled: false,
  hasIssuesEnabled: true,
  defaultBranchRef: { name: "main" },
};

/** A GraphQL function that fails the test if called: REST-only tests must not reach GraphQL. */
function noGql() {
  return fakeGql({}).fn;
}

describe("RepoGateway reads", () => {
  it("maps repository facts, including visibility and the viewer's permission", async () => {
    const { fn, calls } = fakeGql({ RepoInfo: [{ repository: rawRepo }] });
    const repo = await new RepoGateway(fn).getRepo("Potomac-Solutions", "potomac-hq");
    expect(calls[0]?.vars).toEqual({ owner: "Potomac-Solutions", name: "potomac-hq" });
    expect(repo).toEqual({
      id: "R_1",
      owner: "Potomac-Solutions",
      name: "potomac-hq",
      nameWithOwner: "Potomac-Solutions/potomac-hq",
      visibility: "PUBLIC",
      defaultBranch: "main",
      archived: false,
      viewerPermission: "WRITE",
      hasDiscussionsEnabled: false,
      hasIssuesEnabled: true,
    });
  });

  it("maps a repository with no default branch to null", async () => {
    const { fn } = fakeGql({ RepoInfo: [{ repository: { ...rawRepo, defaultBranchRef: null, viewerPermission: null } }] });
    const repo = await new RepoGateway(fn).getRepo("o", "r");
    expect(repo.defaultBranch).toBeNull();
    expect(repo.viewerPermission).toBeNull();
  });

  it("throws NotFoundError when the repository is missing or unreadable", async () => {
    const { fn } = fakeGql({ RepoInfo: [{ repository: null }] });
    await expect(new RepoGateway(fn).getRepo("o", "r")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("pages through repositories and stops at the last page", async () => {
    const page1 = { nodes: [rawRepo, null], pageInfo: { hasNextPage: true, endCursor: "c1" } };
    const page2 = { nodes: [{ ...rawRepo, id: "R_2", name: "other" }], pageInfo: { hasNextPage: false, endCursor: "c2" } };
    const { fn, calls } = fakeGql({ ListRepos: [{ repositoryOwner: { repositories: page1 } }, { repositoryOwner: { repositories: page2 } }] });
    const repos = await new RepoGateway(fn).listRepos("Potomac-Solutions");
    expect(repos.map((r) => r.id)).toEqual(["R_1", "R_2"]);
    expect(calls.map((c) => c.vars?.after)).toEqual([null, "c1"]);
  });

  it("throws NotFoundError when listing repositories for an unknown owner", async () => {
    const { fn } = fakeGql({ ListRepos: [{ repositoryOwner: null }] });
    await expect(new RepoGateway(fn).listRepos("nobody")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("lists labels for a repository node id", async () => {
    const { fn, calls } = fakeGql({
      ListLabels: [{ node: { labels: { nodes: [{ id: "L1", name: "bug", color: "d73a4a", description: null }, null] } } }],
    });
    const labels = await new RepoGateway(fn).listLabels("R_1", 10);
    expect(calls[0]?.vars).toEqual({ repoId: "R_1", first: 10, after: null });
    expect(labels).toEqual([{ id: "L1", name: "bug", color: "d73a4a", description: null }]);
  });

  it("pages labels with the cursor up to max, beyond 100", async () => {
    const page = (from: number, count: number, next: string | null) => ({
      node: {
        labels: {
          nodes: Array.from({ length: count }, (_, i) => ({ id: `L${from + i}`, name: `l${from + i}`, color: "ffffff", description: null })),
          pageInfo: { hasNextPage: next !== null, endCursor: next },
        },
      },
    });
    const { fn, calls } = fakeGql({ ListLabels: [page(0, 100, "c1"), page(100, 100, "c2"), page(200, 5, null)] });
    const labels = await new RepoGateway(fn).listLabels("R_1", 150);
    expect(labels).toHaveLength(150);
    expect(labels.at(-1)?.id).toBe("L149");
    expect(calls.map((c) => c.vars)).toEqual([
      { repoId: "R_1", first: 100, after: null },
      { repoId: "R_1", first: 100, after: "c1" },
    ]);
  });

  it("reads one label by id with its repository, and null for another node type or an unreadable one", async () => {
    const { fn, calls } = fakeGql({
      GetLabel: [
        { node: { id: "L1", name: "bug", color: "d73a4a", description: "Broken", repository: { id: "R_1", nameWithOwner: "o/r" } } },
        { node: {} },
        { node: null },
      ],
    });
    const gw = new RepoGateway(fn);
    expect(await gw.getLabel("L1")).toEqual({ id: "L1", name: "bug", color: "d73a4a", description: "Broken", repositoryId: "R_1", repository: "o/r" });
    expect(calls[0]?.vars).toEqual({ id: "L1" });
    expect(await gw.getLabel("I_1")).toBeNull();
    expect(await gw.getLabel("L_gone")).toBeNull();
  });

  it("throws NotFoundError when the label node is not a repository", async () => {
    const { fn } = fakeGql({ ListLabels: [{ node: {} }] });
    await expect(new RepoGateway(fn).listLabels("I_1")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("reads a file at a ref as text, and returns null for a missing or binary file", async () => {
    const { fn, calls } = fakeGql({
      ReadFile: [
        { repository: { object: { __typename: "Blob", isBinary: false, text: "# Changelog" } } },
        { repository: { object: null } },
        { repository: { object: { __typename: "Blob", isBinary: true, text: null } } },
      ],
    });
    const gw = new RepoGateway(fn);
    expect(await gw.readFile("o", "r", "staging", "CHANGELOG.md")).toBe("# Changelog");
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", expression: "staging:CHANGELOG.md" });
    expect(await gw.readFile("o", "r", "staging", "missing.md")).toBeNull();
    expect(await gw.readFile("o", "r", "staging", "logo.png")).toBeNull();
  });

  it("returns null for a file GitHub returns truncated, so partial text is never used as the whole file", async () => {
    const { fn } = fakeGql({
      ReadFile: [{ repository: { object: { __typename: "Blob", isBinary: false, isTruncated: true, text: "# Changelog\n\n## [Unrel" } } }],
    });
    expect(await new RepoGateway(fn).readFile("o", "r", "staging", "CHANGELOG.md")).toBeNull();
  });

  it("refuses a ref that contains a colon, before any call", async () => {
    const { fn, calls } = fakeGql({});
    await expect(new RepoGateway(fn).readFile("o", "r", "a:b", "x")).rejects.toThrow("A ref cannot contain ':'");
    expect(calls).toHaveLength(0);
  });

  it("returns the oid of a qualified ref, or null when it does not exist", async () => {
    const { fn, calls } = fakeGql({
      RefOid: [{ repository: { ref: { target: { oid: "abc123" } } } }, { repository: { ref: null } }],
    });
    const gw = new RepoGateway(fn);
    expect(await gw.refOid("o", "r", "refs/heads/staging")).toBe("abc123");
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", ref: "refs/heads/staging" });
    expect(await gw.refOid("o", "r", "refs/heads/gone")).toBeNull();
  });

  it("maps Ref.compare to aheadBy and behindBy, and reports a missing base ref", async () => {
    const { fn, calls } = fakeGql({
      CompareRefs: [
        { repository: { ref: { compare: { aheadBy: 3, behindBy: 1 } } } },
        { repository: { ref: null } },
      ],
    });
    const gw = new RepoGateway(fn);
    expect(await gw.compare("o", "r", "main", "staging")).toEqual({ aheadBy: 3, behindBy: 1 });
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", base: "main", head: "staging" });
    await expect(gw.compare("o", "r", "main", "staging")).rejects.toThrow(NotFoundError);
  });

  it("maps check runs and commit statuses to the three gate states", async () => {
    const { fn, calls } = fakeGql({
      BranchChecks: [
        {
          repository: {
            ref: {
              target: {
                oid: "head1",
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      { __typename: "CheckRun", name: "test", conclusion: "SUCCESS", url: "u1", checkSuite: { app: { databaseId: 15368 } } },
                      { __typename: "CheckRun", name: "lint", conclusion: "SKIPPED", url: "u2", checkSuite: { app: null } },
                      { __typename: "CheckRun", name: "build", conclusion: "FAILURE", url: "u3", checkSuite: { app: { databaseId: 15368 } } },
                      { __typename: "CheckRun", name: "deploy", conclusion: "CANCELLED", url: "u4", checkSuite: { app: null } },
                      { __typename: "CheckRun", name: "slow", conclusion: null, url: "u5", checkSuite: { app: null } },
                      { __typename: "StatusContext", context: "ci/legacy", state: "ERROR", targetUrl: null },
                      { __typename: "StatusContext", context: "ci/pending", state: "PENDING", targetUrl: "t" },
                      null,
                    ],
                  },
                },
              },
            },
          },
        },
      ],
    });
    const summary = await new RepoGateway(fn).branchChecks("o", "r", "refs/heads/staging");
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", ref: "refs/heads/staging" });
    expect(summary.headOid).toBe("head1");
    expect(summary.checks).toEqual([
      { name: "test", kind: "CHECK_RUN", state: "SUCCESS", url: "u1", appId: 15368 },
      { name: "lint", kind: "CHECK_RUN", state: "SUCCESS", url: "u2", appId: null },
      { name: "build", kind: "CHECK_RUN", state: "FAILURE", url: "u3", appId: 15368 },
      { name: "deploy", kind: "CHECK_RUN", state: "FAILURE", url: "u4", appId: null },
      { name: "slow", kind: "CHECK_RUN", state: "PENDING", url: "u5", appId: null },
      { name: "ci/legacy", kind: "STATUS", state: "FAILURE", url: null, appId: null },
      { name: "ci/pending", kind: "STATUS", state: "PENDING", url: "t", appId: null },
    ]);
  });

  it("returns no head and no checks for a missing ref, and no checks when a commit has no rollup", async () => {
    const { fn } = fakeGql({
      BranchChecks: [
        { repository: { ref: null } },
        { repository: { ref: { target: { oid: "h2", statusCheckRollup: null } } } },
      ],
    });
    const gw = new RepoGateway(fn);
    expect(await gw.branchChecks("o", "r", "refs/heads/gone")).toEqual({ headOid: null, checks: [] });
    expect(await gw.branchChecks("o", "r", "refs/heads/new")).toEqual({ headOid: "h2", checks: [] });
  });

  it("maps deployments from the latest status, and marks a deployment without a status", async () => {
    const { fn } = fakeGql({
      ListDeployments: [
        {
          repository: {
            deployments: {
              nodes: [
                { environment: "production", createdAt: "2026-11-20T10:00:00Z", latestStatus: { state: "SUCCESS", environmentUrl: "https://hq.example" } },
                { environment: null, createdAt: "2026-11-21T10:00:00Z", latestStatus: null },
              ],
            },
          },
        },
      ],
    });
    const deployments = await new RepoGateway(fn).deployments("o", "r", 5);
    expect(deployments).toEqual([
      { environment: "production", state: "SUCCESS", createdAt: "2026-11-20T10:00:00Z", url: "https://hq.example" },
      { environment: "", state: "NO_STATUS", createdAt: "2026-11-21T10:00:00Z", url: null },
    ]);
  });

  it("pages org members up to the requested count, and reports an unknown organisation", async () => {
    const member = (n: number) => ({ id: `U${n}`, login: `user${n}` });
    const { fn, calls } = fakeGql({
      OrgMembers: [
        { organization: { membersWithRole: { nodes: [member(1), member(2), member(3)], pageInfo: { hasNextPage: true, endCursor: "p1" } } } },
      ],
    });
    const gw = new RepoGateway(fn);
    const members = await gw.orgMembers("Potomac-Solutions", 2);
    expect(members).toEqual([
      { id: "U1", login: "user1" },
      { id: "U2", login: "user2" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.vars).toEqual({ owner: "Potomac-Solutions", first: 100, after: null });

    const missing = fakeGql({ OrgMembers: [{ organization: null }] });
    await expect(new RepoGateway(missing.fn).orgMembers("a-user")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("throws NotFoundError for deployments or assignable users of an unreadable repository", async () => {
    const missing = fakeGql({ ListDeployments: [{ repository: null }], AssignableUsers: [{ repository: null }] });
    const gw = new RepoGateway(missing.fn);
    await expect(gw.deployments("o", "r")).rejects.toBeInstanceOf(NotFoundError);
    await expect(gw.assignableUsers("o", "r")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("returns assignable users for a search, with the query sent to GitHub", async () => {
    const { fn, calls } = fakeGql({
      AssignableUsers: [{ repository: { assignableUsers: { nodes: [{ id: "U9", login: "mnich" }, null] } } }],
    });
    const users = await new RepoGateway(fn).assignableUsers("o", "r", "mn", 5);
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", query: "mn", first: 5 });
    expect(users).toEqual([{ id: "U9", login: "mnich" }]);
  });
});

describe("RepoGateway milestones", () => {
  const rawMilestone = {
    id: "MI_1",
    number: 2,
    title: "v1",
    state: "OPEN",
    dueOn: "2026-12-31T00:00:00Z",
    description: null,
    openIssueCount: 4,
    closedIssueCount: 6,
  };

  it("lists milestones through GraphQL, with the open and closed counts renamed", async () => {
    const { fn, calls } = fakeGql({ ListMilestones: [{ repository: { milestones: { nodes: [rawMilestone], pageInfo: { hasNextPage: false, endCursor: null } } } }] });
    const milestones = await new RepoGateway(fn).listMilestones("o", "r", "OPEN");
    expect(calls[0]?.vars).toEqual({ owner: "o", name: "r", states: ["OPEN"], first: 50, after: null });
    expect(milestones).toEqual([
      { id: "MI_1", number: 2, title: "v1", state: "OPEN", dueOn: "2026-12-31T00:00:00Z", description: null, openIssues: 4, closedIssues: 6 },
    ]);
  });

  it("sends no state filter when listing all milestones", async () => {
    const { fn, calls } = fakeGql({ ListMilestones: [{ repository: { milestones: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }] });
    await new RepoGateway(fn).listMilestones("o", "r", "ALL");
    expect(calls[0]?.vars?.states).toBeNull();
  });

  it("follows pages of 100 past the first, up to the maximum asked for", async () => {
    const page = (from: number, count: number, next: string | null) => ({
      repository: {
        milestones: {
          nodes: Array.from({ length: count }, (_, i) => ({ ...rawMilestone, id: `MI_${from + i}`, number: from + i })),
          pageInfo: { hasNextPage: next !== null, endCursor: next },
        },
      },
    });
    const { fn, calls } = fakeGql({ ListMilestones: [page(1, 100, "c1"), page(101, 100, "c2"), page(201, 100, null)] });
    const all = await new RepoGateway(fn).listMilestones("o", "r", "OPEN", 250);
    expect(all).toHaveLength(250);
    expect(all.at(-1)?.number).toBe(250);
    expect(calls.map((c) => [c.vars?.first, c.vars?.after])).toEqual([
      [100, null],
      [100, "c1"],
      [100, "c2"],
    ]);
  });
});

describe("RepoGateway.getReleaseByNodeId (D45)", () => {
  it("reads a release with its repository id, and answers null for anything else", async () => {
    const release = { id: "RE_1", name: null, tagName: "v1.3.0", url: "https://github.com/o/r/releases/tag/v1.3.0", isDraft: false, isPrerelease: false, isLatest: true, publishedAt: "2026-12-01T00:00:00Z", repository: { id: "R_1" } };
    const { fn } = fakeGql({ ReleaseById: [{ node: release }, { node: {} }, { node: null }] });
    const gw = new RepoGateway(fn);
    expect(await gw.getReleaseByNodeId("RE_1")).toEqual({
      id: "RE_1",
      name: null,
      tagName: "v1.3.0",
      url: "https://github.com/o/r/releases/tag/v1.3.0",
      isDraft: false,
      isPrerelease: false,
      isLatest: true,
      publishedAt: "2026-12-01T00:00:00Z",
      repositoryId: "R_1",
    });
    expect(await gw.getReleaseByNodeId("I_1")).toBeNull();
    expect(await gw.getReleaseByNodeId("gone")).toBeNull();
  });

  it("creates a milestone over REST, sending the due date as midnight UTC and using node_id as the id", async () => {
    const { fn: rest, calls } = fakeRest({
      "POST /repos/{owner}/{repo}/milestones": [
        {
          status: 201,
          data: { node_id: "MI_9", number: 3, title: "v2", state: "open", due_on: "2027-01-15T00:00:00Z", description: "Q1", open_issues: 0, closed_issues: 0 },
        },
      ],
    });
    const created = await new RepoGateway(noGql(), rest).createMilestone("o", "r", { title: "v2", description: "Q1", dueOn: "2027-01-15" });
    expect(calls[0]?.route).toBe("POST /repos/{owner}/{repo}/milestones");
    expect(calls[0]?.params).toEqual({ owner: "o", repo: "r", title: "v2", description: "Q1", due_on: "2027-01-15T00:00:00Z" });
    expect(created).toEqual({ id: "MI_9", number: 3, title: "v2", state: "OPEN", dueOn: "2027-01-15T00:00:00Z", description: "Q1", openIssues: 0, closedIssues: 0 });
  });

  it("sends REST params for a milestone create without optional fields", async () => {
    const { fn: rest, calls } = fakeRest({
      "POST /repos/{owner}/{repo}/milestones": [{ status: 201, data: { node_id: "MI_10", number: 4, title: "v3", state: "open", due_on: null, description: null, open_issues: 0, closed_issues: 0 } }],
    });
    await new RepoGateway(noGql(), rest).createMilestone("o", "r", { title: "v3" });
    expect(calls[0]?.params).toEqual({ owner: "o", repo: "r", title: "v3" });
  });

  it("turns a refused REST write into a GitHubRequestError with the status", async () => {
    const { fn: rest } = fakeRest({ "POST /repos/{owner}/{repo}/milestones": [{ status: 422, data: {} }] });
    await expect(new RepoGateway(noGql(), rest).createMilestone("o", "r", { title: "" })).rejects.toBeInstanceOf(GitHubRequestError);
  });

  it("rejects a malformed due date before calling GitHub", async () => {
    const { fn: rest, calls } = fakeRest({});
    await expect(new RepoGateway(noGql(), rest).createMilestone("o", "r", { title: "x", dueOn: "31/12/2026" })).rejects.toThrow(/YYYY-MM-DD/);
    expect(calls).toHaveLength(0);
  });

  it("updates a milestone over REST, sending a null due date to clear it and the lowercase state", async () => {
    const { fn: rest, calls } = fakeRest({
      "PATCH /repos/{owner}/{repo}/milestones/{milestone_number}": [{ status: 200, data: {} }],
    });
    await new RepoGateway(noGql(), rest).updateMilestone("o", "r", 7, { dueOn: null, state: "closed" });
    expect(calls[0]?.params).toEqual({ owner: "o", repo: "r", milestone_number: 7, due_on: null, state: "closed" });
  });

  it("deletes a milestone over REST", async () => {
    const { fn: rest, calls } = fakeRest({ "DELETE /repos/{owner}/{repo}/milestones/{milestone_number}": [{ status: 204, data: undefined }] });
    await new RepoGateway(noGql(), rest).deleteMilestone("o", "r", 7);
    expect(calls[0]).toEqual({ route: "DELETE /repos/{owner}/{repo}/milestones/{milestone_number}", params: { owner: "o", repo: "r", milestone_number: 7 } });
  });

  it("refuses milestone writes when the gateway has no REST access", async () => {
    await expect(new RepoGateway(noGql()).deleteMilestone("o", "r", 1)).rejects.toThrow(/REST access/);
  });
});

describe("RepoGateway labels", () => {
  it("creates a label on a repository node, omitting an absent description", async () => {
    const { fn, calls } = fakeGql({
      CreateLabel: [{ createLabel: { label: { id: "L2", name: "needs-review", color: "fbca04", description: null } } }],
    });
    const label = await new RepoGateway(fn).createLabel("R_1", { name: "needs-review", color: "fbca04" });
    expect(calls[0]?.vars).toEqual({ input: { repositoryId: "R_1", name: "needs-review", color: "fbca04" } });
    expect(Object.keys(calls[0]?.vars?.input as object)).not.toContain("description");
    expect(label).toEqual({ id: "L2", name: "needs-review", color: "fbca04", description: null });
  });

  it("updates only the fields given, and deletes by label id", async () => {
    const { fn, calls } = fakeGql({ UpdateLabel: [{ updateLabel: { label: { id: "L2" } } }], DeleteLabel: [{ deleteLabel: { clientMutationId: null } }] });
    const gw = new RepoGateway(fn);
    await gw.updateLabel("L2", { color: "0e8a16" });
    expect(calls[0]?.vars).toEqual({ input: { id: "L2", color: "0e8a16" } });
    await gw.deleteLabel("L2");
    expect(calls[1]?.vars).toEqual({ input: { id: "L2" } });
  });
});

describe("RepoGateway issue forms", () => {
  /** A file in .github/ISSUE_TEMPLATE, as the READ_INTAKE_TEMPLATES query returns it. */
  function file(name: string, text: string | null = `name: ${name}`, flags: { isBinary?: boolean; isTruncated?: boolean } = {}) {
    return {
      name,
      object: { __typename: "Blob", isBinary: flags.isBinary ?? false, isTruncated: flags.isTruncated ?? false, text },
    };
  }

  /** The directory: a Tree whose entries are the files and subdirectories. */
  function directory(...entries: unknown[]) {
    return { repository: { object: { __typename: "Tree", entries } } };
  }

  it("reads the default branch's issue template directory, in the one query that names it", () => {
    expect(READ_INTAKE_TEMPLATES).toContain('object(expression: "HEAD:.github/ISSUE_TEMPLATE")');
  });

  it("returns the .yml and .yaml templates, without config.yml, other files, or subdirectories", async () => {
    const { fn, calls } = fakeGql({
      ReadIntakeTemplates: [
        directory(
          file("bug.yml", "name: Bug"),
          file("config.yml", "blank_issues_enabled: false"),
          file("feature.yaml", "name: Feature"),
          file("README.md", "# Templates"),
          file("notes.txt", "x"),
          file(".yml", "x"),
          { name: "nested", object: { __typename: "Tree", entries: null } },
        ),
      ],
    });
    expect(await new RepoGateway(fn).readIntakeTemplates("Potomac-Solutions", "potomac-hq")).toEqual([
      { slug: "bug", text: "name: Bug" },
      { slug: "feature", text: "name: Feature" },
    ]);
    expect(calls).toEqual([{ op: "ReadIntakeTemplates", vars: { owner: "Potomac-Solutions", name: "potomac-hq" } }]);
  });

  it("skips binary, truncated, text-less and over-long files, and keeps one of exactly 65,536 characters", async () => {
    const { fn } = fakeGql({
      ReadIntakeTemplates: [
        directory(
          file("binary.yml", null, { isBinary: true }),
          file("cut.yml", "name: Cut", { isTruncated: true }),
          file("empty-text.yml", null),
          file("long.yml", "x".repeat(65537)),
          file("exact.yml", "x".repeat(65536)),
        ),
      ],
    });
    const templates = await new RepoGateway(fn).readIntakeTemplates("o", "r");
    expect(templates.map((template) => template.slug)).toEqual(["exact"]);
  });

  it("returns at most 25 templates, counting only the ones it keeps", async () => {
    const entries = [file("notes.txt"), ...Array.from({ length: 30 }, (_, i) => file(`t${i}.yml`, `name: ${i}`))];
    const { fn } = fakeGql({ ReadIntakeTemplates: [directory(...entries)] });
    const templates = await new RepoGateway(fn).readIntakeTemplates("o", "r");
    expect(templates).toHaveLength(25);
    expect(templates[0]).toEqual({ slug: "t0", text: "name: 0" });
    expect(templates[24]).toEqual({ slug: "t24", text: "name: 24" });
  });

  it("returns an empty list when the directory is missing, is a file, or has no entries", async () => {
    const missing = fakeGql({ ReadIntakeTemplates: [{ repository: { object: null } }] });
    expect(await new RepoGateway(missing.fn).readIntakeTemplates("o", "r")).toEqual([]);
    const asFile = fakeGql({ ReadIntakeTemplates: [{ repository: { object: { __typename: "Blob" } } }] });
    expect(await new RepoGateway(asFile.fn).readIntakeTemplates("o", "r")).toEqual([]);
    const empty = fakeGql({ ReadIntakeTemplates: [directory()] });
    expect(await new RepoGateway(empty.fn).readIntakeTemplates("o", "r")).toEqual([]);
  });

  it("throws NotFoundError when the repository is missing or unreadable", async () => {
    const { fn } = fakeGql({ ReadIntakeTemplates: [{ repository: null }] });
    await expect(new RepoGateway(fn).readIntakeTemplates("o", "r")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("RepoGateway.findLabelId", () => {
  it("returns the id of the label with that name, and sends the owner, the name and the label", async () => {
    const { fn, calls } = fakeGql({ RepoLabelId: [{ repository: { label: { id: "L_bug" } } }] });
    expect(await new RepoGateway(fn).findLabelId("Potomac-Solutions", "potomac-hq", "bug")).toBe("L_bug");
    expect(calls).toEqual([{ op: "RepoLabelId", vars: { owner: "Potomac-Solutions", name: "potomac-hq", label: "bug" } }]);
  });

  it("returns null when the repository has no label of that name", async () => {
    const { fn } = fakeGql({ RepoLabelId: [{ repository: { label: null } }] });
    expect(await new RepoGateway(fn).findLabelId("o", "r", "missing")).toBeNull();
  });

  it("throws NotFoundError when the repository is missing or unreadable", async () => {
    const { fn } = fakeGql({ RepoLabelId: [{ repository: null }] });
    await expect(new RepoGateway(fn).findLabelId("o", "r", "bug")).rejects.toBeInstanceOf(NotFoundError);
  });
});
