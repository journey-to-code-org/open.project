import { createActingGateways, GraphQLRequestError, type RestResponse } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { afterEach, describe, expect, it } from "vitest";
import { fakeGql, fakeRest } from "@open-project/core/testing";
import { buildApp } from "../../app";
import { LiveFeed } from "../../live-feed";
import { createFakeGitHubPort } from "../../testing/fake-github";

// Routes of DESIGN.md 5.2 through the real app, the fake GitHub port and the real core gateways over
// fake GraphQL and REST functions, so each test sees the exact documents and REST calls a route makes.

const POTOMAC_GATES = JSON.stringify([
  {
    repository: "Potomac-Solutions/potomac-hq",
    stagingBranch: "staging",
    mainBranch: "main",
    requiredChecks: ["Changelog gate"],
    changelogFile: "CHANGELOG.md",
    versionFile: "package.json",
    dependabotExempt: true,
    checkAppId: 15368,
    mainMergers: ["owner"],
    denyWrites: ["labels", "milestones", "branches", "settings"],
    denyAutomation: true,
  },
]);

function rawRepo(over: Partial<{ owner: string; name: string; visibility: string; hasIssuesEnabled: boolean }> = {}) {
  const owner = over.owner ?? "acme";
  const name = over.name ?? "widgets";
  return {
    id: "R_1",
    name,
    nameWithOwner: `${owner}/${name}`,
    owner: { login: owner },
    visibility: over.visibility ?? "PRIVATE",
    isArchived: false,
    viewerPermission: "WRITE",
    hasDiscussionsEnabled: false,
    hasIssuesEnabled: over.hasIssuesEnabled ?? true,
    defaultBranchRef: { name: "main" },
  };
}
const repoAnswer = (over?: Parameters<typeof rawRepo>[0]) => ({ repository: rawRepo(over) });
const label = (id: string, name = "bug") => ({ id, name, color: "d73a4a", description: null });
/** GetLabel's answer: the label with the repository it belongs to (R_1 is the path's repository). */
const labelNode = (id: string, repositoryId = "R_1") => ({ node: { ...label(id), repository: { id: repositoryId, nameWithOwner: "acme/widgets" } } });
const restMilestone = {
  node_id: "MI_1",
  number: 4,
  title: "v1",
  state: "open",
  due_on: "2026-12-01T00:00:00Z",
  description: null,
  open_issues: 0,
  closed_issues: 0,
};

const saved = process.env.REPO_GATES;
afterEach(() => {
  if (saved === undefined) delete process.env.REPO_GATES;
  else process.env.REPO_GATES = saved;
});

async function start(gqlAnswers: Record<string, unknown[]> = {}, restAnswers: Record<string, Partial<RestResponse<unknown>>[]> = {}) {
  const gql = fakeGql(gqlAnswers);
  const rest = fakeRest(restAnswers);
  // A queued Error is thrown, as GitHub's GraphQL transport would.
  const throwing = (async (query: string, vars?: Record<string, unknown>) => {
    const out = await gql.fn(query, vars);
    if (out instanceof Error) throw out;
    return out;
  }) as typeof gql.fn;
  const gateways = createActingGateways({ gql: throwing, rest: rest.fn });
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
  return { app, call, gql, rest, ops };
}

describe("repository reads", () => {
  it("lists an owner's repositories, capped by first", async () => {
    const page = { repositoryOwner: { repositories: { nodes: [rawRepo({ name: "a" }), rawRepo({ name: "b" })], pageInfo: { hasNextPage: false, endCursor: null } } } };
    const { call } = await start({ ListRepos: [page] });
    const res = await call("GET", "/api/owners/acme/repos?first=1");
    expect(res.statusCode).toBe(200);
    expect(res.json().map((r: { name: string }) => r.name)).toEqual(["a"]);
  });

  it("refuses a malformed owner with 400 and an out-of-range first", async () => {
    const { call, ops } = await start();
    expect((await call("GET", "/api/owners/-bad/repos")).statusCode).toBe(400);
    expect((await call("GET", "/api/owners/acme/repos?first=101")).statusCode).toBe(400);
    expect(ops()).toEqual([]);
  });

  it("returns the repository with its visibility and no denied writes by default", async () => {
    const { call } = await start({ RepoInfo: [repoAnswer({ visibility: "PUBLIC" })] });
    const res = await call("GET", "/api/repos/acme/widgets");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "R_1", visibility: "PUBLIC", hasIssuesEnabled: true, denyWrites: [], releaseConfigured: false });
  });

  it("reports the denied write areas from REPO_GATES, matched case-insensitively", async () => {
    process.env.REPO_GATES = POTOMAC_GATES;
    const { call } = await start({ RepoInfo: [repoAnswer({ owner: "Potomac-Solutions", name: "potomac-hq", visibility: "PUBLIC" })] });
    const res = await call("GET", "/api/repos/potomac-solutions/POTOMAC-HQ");
    expect(res.json().denyWrites).toEqual(["labels", "milestones", "branches", "settings"]);
    expect(res.json().releaseConfigured).toBe(true);
    expect(res.json()).not.toHaveProperty("mainMergers");
  });

  it("is 404 for a repository the person cannot read", async () => {
    const { call } = await start({ RepoInfo: [{ repository: null }] });
    expect((await call("GET", "/api/repos/acme/hidden")).statusCode).toBe(404);
  });

  it("refuses a malformed repository name with 400, and '..' never reaches GitHub", async () => {
    const { call, ops } = await start();
    expect((await call("GET", "/api/repos/acme/bad%20name")).statusCode).toBe(400);
    expect([400, 404]).toContain((await call("GET", "/api/repos/acme/%2E%2E")).statusCode);
    expect(ops()).toEqual([]);
  });

  it("is 401 without a session", async () => {
    const { app } = await start();
    expect((await app.inject({ method: "GET", url: "/api/repos/acme/widgets" })).statusCode).toBe(401);
  });

  it("suggests assignable users with the query sent to GitHub", async () => {
    const { call, gql } = await start({
      AssignableUsers: [{ repository: { assignableUsers: { nodes: [{ id: "U_1", login: "amy" }] } } }],
    });
    const res = await call("GET", "/api/repos/acme/widgets/assignees?q=am");
    expect(res.json()).toEqual({ members: [{ id: "U_1", login: "amy" }] });
    expect(gql.calls[0]?.vars).toMatchObject({ owner: "acme", name: "widgets", query: "am" });
  });
});

describe("labels", () => {
  it("lists labels by the repository node id", async () => {
    const { call, gql } = await start({ RepoInfo: [repoAnswer()], ListLabels: [{ node: { labels: { nodes: [label("LA_1")] } } }] });
    const res = await call("GET", "/api/repos/acme/widgets/labels?first=20");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([label("LA_1")]);
    expect(gql.calls[1]?.vars).toEqual({ repoId: "R_1", first: 20, after: null });
  });

  it("follows the label cursor past the first page", async () => {
    const page = (ids: string[], next: string | null) => ({
      node: { labels: { nodes: ids.map((id) => label(id)), pageInfo: { hasNextPage: next !== null, endCursor: next } } },
    });
    const { call, gql } = await start({ RepoInfo: [repoAnswer()], ListLabels: [page(["LA_1"], "c1"), page(["LA_2"], null)] });
    const res = await call("GET", "/api/repos/acme/widgets/labels?first=2");
    expect(res.json().map((l: { id: string }) => l.id)).toEqual(["LA_1", "LA_2"]);
    expect(gql.calls[2]?.vars).toEqual({ repoId: "R_1", first: 2, after: "c1" });
  });

  it("creates a label on a private repository with the colour in lower case", async () => {
    const { call, gql } = await start({ RepoInfo: [repoAnswer()], CreateLabel: [{ createLabel: { label: label("LA_9", "ux") } }] });
    const res = await call("POST", "/api/repos/acme/widgets/labels", { name: "ux", color: "A2EEEF" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: "LA_9", name: "ux" });
    expect(gql.calls[1]).toEqual({ op: "CreateLabel", vars: { input: { repositoryId: "R_1", name: "ux", color: "a2eeef" } } });
  });

  it("refuses a bad colour with 400 before any GitHub call", async () => {
    const { call, ops } = await start();
    for (const color of ["fff", "zzzzzz", "#d73a4a"]) {
      expect((await call("POST", "/api/repos/acme/widgets/labels", { name: "x", color })).statusCode).toBe(400);
    }
    expect(ops()).toEqual([]);
  });

  it("needs visibilityConfirm on a public repository (422, gate visibility) and writes nothing without it", async () => {
    const { call, ops } = await start({ RepoInfo: [repoAnswer({ visibility: "PUBLIC" })] });
    const res = await call("POST", "/api/repos/acme/widgets/labels", { name: "ux", color: "a2eeef" });
    expect(res.statusCode).toBe(422);
    expect(res.json().gate).toBe("visibility");
    expect(ops()).toEqual(["RepoInfo"]);
  });

  it("creates on a public repository once visibilityConfirm is PUBLIC", async () => {
    const { call } = await start({ RepoInfo: [repoAnswer({ visibility: "PUBLIC" })], CreateLabel: [{ createLabel: { label: label("LA_9") } }] });
    const res = await call("POST", "/api/repos/acme/widgets/labels", { name: "bug", color: "d73a4a", visibilityConfirm: "PUBLIC" });
    expect(res.statusCode).toBe(201);
  });

  it("refuses label writes on potomac-hq (denyWrites, D24 and D40) even with the confirm", async () => {
    process.env.REPO_GATES = POTOMAC_GATES;
    const potomac = () => repoAnswer({ owner: "Potomac-Solutions", name: "potomac-hq", visibility: "PUBLIC" });
    const { call, ops } = await start({ RepoInfo: [potomac(), potomac(), potomac()] });
    const create = await call("POST", "/api/repos/Potomac-Solutions/potomac-hq/labels", { name: "x", color: "ffffff", visibilityConfirm: "PUBLIC" });
    expect(create.statusCode).toBe(403);
    expect(create.json().error).toMatch(/turned off/);
    expect((await call("PATCH", "/api/repos/Potomac-Solutions/potomac-hq/labels/LA_1", { name: "y", visibilityConfirm: "PUBLIC" })).statusCode).toBe(403);
    expect((await call("DELETE", "/api/repos/Potomac-Solutions/potomac-hq/labels/LA_1")).statusCode).toBe(403);
    expect(ops()).toEqual(["RepoInfo", "RepoInfo", "RepoInfo"]);
  });

  it("denyWrites applies only to the configured repository", async () => {
    process.env.REPO_GATES = POTOMAC_GATES;
    const { call } = await start({ RepoInfo: [repoAnswer()], CreateLabel: [{ createLabel: { label: label("LA_2") } }] });
    expect((await call("POST", "/api/repos/acme/widgets/labels", { name: "x", color: "ffffff" })).statusCode).toBe(201);
  });

  it("maps a GitHub rejection to 422", async () => {
    const { call } = await start({
      RepoInfo: [repoAnswer()],
      CreateLabel: [new GraphQLRequestError("UNPROCESSABLE", "Name has already been taken", 200)],
    });
    const res = await call("POST", "/api/repos/acme/widgets/labels", { name: "bug", color: "d73a4a" });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toContain("already been taken");
  });

  it("renames and recolours a label of this repository", async () => {
    const { call, gql, ops } = await start({
      RepoInfo: [repoAnswer()],
      GetLabel: [labelNode("LA_1")],
      UpdateLabel: [{}],
    });
    const res = await call("PATCH", "/api/repos/acme/widgets/labels/LA_1", { name: "defect", color: "B60205" });
    expect(res.statusCode).toBe(204);
    // The label is looked up by id, so a repository with more than 100 labels is no obstacle.
    expect(ops()).toEqual(["RepoInfo", "GetLabel", "UpdateLabel"]);
    expect(gql.calls[1]?.vars).toEqual({ id: "LA_1" });
    expect(gql.calls.at(-1)).toEqual({ op: "UpdateLabel", vars: { input: { id: "LA_1", name: "defect", color: "b60205" } } });
  });

  it("is 404 for a label id that is not in the path's repository, and writes nothing", async () => {
    const { call, ops } = await start({
      RepoInfo: [repoAnswer(), repoAnswer(), repoAnswer()],
      GetLabel: [labelNode("LA_OTHER", "R_2"), { node: {} }, { node: null }],
    });
    expect((await call("PATCH", "/api/repos/acme/widgets/labels/LA_OTHER", { name: "x" })).statusCode).toBe(404);
    // A node that is not a label, and a label the caller cannot see.
    expect((await call("PATCH", "/api/repos/acme/widgets/labels/I_1", { name: "x" })).statusCode).toBe(404);
    expect((await call("DELETE", "/api/repos/acme/widgets/labels/LA_GONE")).statusCode).toBe(404);
    expect(ops()).not.toContain("UpdateLabel");
    expect(ops()).not.toContain("DeleteLabel");
  });

  it("refuses a malformed label id and an empty edit with 400", async () => {
    const { call, ops } = await start();
    expect((await call("PATCH", "/api/repos/acme/widgets/labels/bad%20id", { name: "x" })).statusCode).toBe(400);
    expect((await call("PATCH", "/api/repos/acme/widgets/labels/LA_1", {})).statusCode).toBe(400);
    expect((await call("PATCH", "/api/repos/acme/widgets/labels/LA_1", { visibilityConfirm: "PUBLIC" })).statusCode).toBe(400);
    expect(ops()).toEqual([]);
  });

  it("deletes a label of this repository", async () => {
    const { call, gql } = await start({
      RepoInfo: [repoAnswer()],
      GetLabel: [labelNode("LA_1")],
      DeleteLabel: [{}],
    });
    expect((await call("DELETE", "/api/repos/acme/widgets/labels/LA_1")).statusCode).toBe(204);
    expect(gql.calls.at(-1)).toEqual({ op: "DeleteLabel", vars: { input: { id: "LA_1" } } });
  });
});

describe("milestones", () => {
  const list = { repository: { milestones: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } };

  it("reads milestones through GraphQL with the state filter", async () => {
    const { call, gql } = await start({ ListMilestones: [list, list] });
    expect((await call("GET", "/api/repos/acme/widgets/milestones")).statusCode).toBe(200);
    expect(gql.calls[0]?.vars).toMatchObject({ states: ["OPEN"] });
    await call("GET", "/api/repos/acme/widgets/milestones?state=all");
    expect(gql.calls[1]?.vars).toMatchObject({ states: null });
    expect((await call("GET", "/api/repos/acme/widgets/milestones?state=later")).statusCode).toBe(400);
  });

  it("creates a milestone through REST with the due date at midnight UTC", async () => {
    const { call, rest } = await start({ RepoInfo: [repoAnswer()] }, { "POST /repos/{owner}/{repo}/milestones": [{ status: 201, data: restMilestone }] });
    const res = await call("POST", "/api/repos/acme/widgets/milestones", { title: "v1", dueOn: "2026-12-01", description: "first" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: "MI_1", number: 4, state: "OPEN" });
    expect(rest.calls).toEqual([
      {
        route: "POST /repos/{owner}/{repo}/milestones",
        params: { owner: "acme", repo: "widgets", title: "v1", description: "first", due_on: "2026-12-01T00:00:00Z" },
      },
    ]);
  });

  it("refuses a bad due date with 400 before any GitHub call", async () => {
    const { call, ops, rest } = await start();
    for (const dueOn of ["2026-02-30", "12/01/2026", "2026-1-1"]) {
      expect((await call("POST", "/api/repos/acme/widgets/milestones", { title: "v1", dueOn })).statusCode).toBe(400);
    }
    expect((await call("PATCH", "/api/repos/acme/widgets/milestones/4", { dueOn: "2026-13-01" })).statusCode).toBe(400);
    expect(ops()).toEqual([]);
    expect(rest.calls).toEqual([]);
  });

  it("needs visibilityConfirm on a public repository", async () => {
    const { call, rest } = await start({ RepoInfo: [repoAnswer({ visibility: "PUBLIC" })] });
    const res = await call("POST", "/api/repos/acme/widgets/milestones", { title: "v1" });
    expect(res.statusCode).toBe(422);
    expect(rest.calls).toEqual([]);
  });

  it("refuses milestone writes on potomac-hq (denyWrites) and sends no REST call", async () => {
    process.env.REPO_GATES = POTOMAC_GATES;
    const potomac = () => repoAnswer({ owner: "Potomac-Solutions", name: "potomac-hq", visibility: "PUBLIC" });
    const { call, rest } = await start({ RepoInfo: [potomac(), potomac(), potomac()] });
    expect((await call("POST", "/api/repos/Potomac-Solutions/potomac-hq/milestones", { title: "v1", visibilityConfirm: "PUBLIC" })).statusCode).toBe(403);
    expect((await call("PATCH", "/api/repos/Potomac-Solutions/potomac-hq/milestones/1", { state: "closed", visibilityConfirm: "PUBLIC" })).statusCode).toBe(403);
    expect((await call("DELETE", "/api/repos/Potomac-Solutions/potomac-hq/milestones/1")).statusCode).toBe(403);
    expect(rest.calls).toEqual([]);
  });

  it("edits a milestone through REST, clearing the due date with null", async () => {
    const { call, rest } = await start(
      { RepoInfo: [repoAnswer()] },
      { "PATCH /repos/{owner}/{repo}/milestones/{milestone_number}": [{ status: 200, data: restMilestone }] },
    );
    const res = await call("PATCH", "/api/repos/acme/widgets/milestones/4", { dueOn: null, state: "closed" });
    expect(res.statusCode).toBe(204);
    expect(rest.calls[0]).toEqual({
      route: "PATCH /repos/{owner}/{repo}/milestones/{milestone_number}",
      params: { owner: "acme", repo: "widgets", milestone_number: 4, due_on: null, state: "closed" },
    });
  });

  it("refuses a milestone number of 0 and an empty edit with 400", async () => {
    const { call } = await start();
    expect((await call("PATCH", "/api/repos/acme/widgets/milestones/0", { title: "x" })).statusCode).toBe(400);
    expect((await call("PATCH", "/api/repos/acme/widgets/milestones/4", {})).statusCode).toBe(400);
  });

  it("deletes a milestone through REST, and a REST 404 is 404", async () => {
    const route = "DELETE /repos/{owner}/{repo}/milestones/{milestone_number}";
    const { call, rest } = await start({ RepoInfo: [repoAnswer(), repoAnswer()] }, { [route]: [{ status: 204 }, { status: 404 }] });
    expect((await call("DELETE", "/api/repos/acme/widgets/milestones/4")).statusCode).toBe(204);
    expect(rest.calls[0]).toEqual({ route, params: { owner: "acme", repo: "widgets", milestone_number: 4 } });
    expect((await call("DELETE", "/api/repos/acme/widgets/milestones/9")).statusCode).toBe(404);
  });
});
