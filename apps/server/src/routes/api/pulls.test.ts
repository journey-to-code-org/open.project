import { createActingGateways, GraphQLRequestError, type GraphQLFn, type RepoGateConfig, type RestFn } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { pullRoutes } from "./pulls";
import { mapError } from "./shared";

// Routes of DESIGN.md 5.6 through the fake GitHub port and the real core gateways over a recording GraphQL
// transport, so every test sees the exact documents a route sends. `mutations()` lists the GraphQL mutations
// sent, which is how "refused before any GitHub write" is asserted.

const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
const NO_MORE = { hasNextPage: false, endCursor: null };
const REQUIRED = [
  "Domain tests, nothing installed",
  "Types, boundaries, unit and integration tests",
  "End-to-end tests",
  "Changelog gate",
  "Container builds and starts",
];
const POTOMAC: RepoGateConfig = {
  repository: "Potomac-Solutions/potomac-hq",
  stagingBranch: "staging",
  mainBranch: "main",
  requiredChecks: REQUIRED,
  changelogFile: "CHANGELOG.md",
  versionFile: "package.json",
  dependabotExempt: true,
  checkAppId: 15368,
  mainMergers: ["mikey"],
  denyWrites: ["labels", "milestones", "branches", "settings"],
  denyAutomation: true,
};
/** The same repository without the branch-write deny, to test the staging-into-main refusal on its own. */
const BRANCHES_ALLOWED: RepoGateConfig = { ...POTOMAC, denyWrites: ["labels", "milestones", "settings"] };
const BASE = "/api/repos/Potomac-Solutions/potomac-hq";
const RELEASE_CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n## [1.3.0] - 2026-11-28\n\n- Add the export button\n\n## [1.2.0] - 2026-11-01\n\n- Ship the board\n";

const checkRun = (name: string, conclusion: string | null = "SUCCESS", appId = 15368) => ({
  __typename: "CheckRun",
  name,
  conclusion,
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  detailsUrl: `https://github.com/checks/${encodeURIComponent(name)}`,
  checkSuite: { app: { databaseId: appId } },
});
const file = (path: string) => ({ path, additions: 1, deletions: 0, changeType: "MODIFIED", viewerViewedState: "UNVIEWED" });

/** A feature PR into staging that passes every gate, shaped like the PullDetailFields document returns. */
function rawPull(over: Record<string, unknown> = {}) {
  return {
    id: "PR_7",
    number: 7,
    title: "feat: add the export button",
    url: "https://github.com/Potomac-Solutions/potomac-hq/pull/7",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/export",
    baseRefName: "staging",
    headRefOid: HEAD,
    isCrossRepository: false,
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    updatedAt: "2026-11-28T00:00:00Z",
    author: { login: "ana" },
    headRepository: { nameWithOwner: "Potomac-Solutions/potomac-hq" },
    statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: NO_MORE, nodes: REQUIRED.map((n) => checkRun(n)) } },
    labels: { nodes: [] },
    milestone: null,
    assignees: { nodes: [] },
    body: "Adds the export button.",
    viewerDidAuthor: false,
    commits: { totalCount: 2 },
    repository: { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false },
    reviews: { nodes: [] },
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [] },
    reviewThreads: {
      nodes: [{ id: "PRRT_1", path: "src/a.ts", line: 3, isResolved: false, isOutdated: false, diffSide: "RIGHT", comments: { nodes: [] } }],
    },
    files: { pageInfo: NO_MORE, nodes: [file("src/a.ts"), file("CHANGELOG.md")] },
    projectItems: { nodes: [] },
    ...over,
  };
}

/** The release PR: staging into main, same repository, version 1.3.0 prepared. */
const releasePull = (over: Record<string, unknown> = {}) =>
  rawPull({
    id: "PR_9",
    number: 9,
    title: "Release 1.3.0",
    baseRefName: "main",
    headRefName: "staging",
    files: { pageInfo: NO_MORE, nodes: [file("CHANGELOG.md"), file("package.json")] },
    ...over,
  });

const pullAnswer = (raw: unknown) => ({ repository: { pullRequest: raw } });

function repoInfo(over: Record<string, unknown> = {}) {
  return {
    repository: {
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
      ...over,
    },
  };
}

const blob = (text: string | undefined) => ({ repository: { object: text === undefined ? null : { __typename: "Blob", isBinary: false, text } } });
const readFiles = (files: Record<string, string>) => (vars: Record<string, unknown>) => blob(files[String(vars.expression)]);

type Handler = unknown | ((vars: Record<string, unknown>) => unknown);
interface Call {
  op: string;
  mutation: boolean;
  vars: Record<string, unknown>;
}

function defaults(): Record<string, Handler> {
  return {
    RepoInfo: repoInfo(),
    GetPull: pullAnswer(rawPull()),
    ReadFile: readFiles({ [`${HEAD}:package.json`]: '{"version":"1.3.0"}', [`${HEAD}:CHANGELOG.md`]: RELEASE_CHANGELOG }),
    PendingReview: { node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [] } } },
    AddReview: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", state: "PENDING" } } },
    SubmitReview: { submitPullRequestReview: { pullRequestReview: { id: "PRR_1", state: "COMMENTED" } } },
    AddThread: { addPullRequestReviewThread: { thread: { id: "PRRT_2" } } },
    ReplyThread: { addPullRequestReviewThreadReply: { comment: { id: "PRRC_2" } } },
    ResolveThread: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } },
    UnresolveThread: { unresolveReviewThread: { thread: { id: "PRRT_1", isResolved: false } } },
    RequestReviews: { requestReviews: { pullRequest: { id: "PR_7" } } },
    MarkReady: { markPullRequestReadyForReview: { pullRequest: { id: "PR_7", isDraft: false } } },
    ConvertToDraft: { convertPullRequestToDraft: { pullRequest: { id: "PR_7", isDraft: true } } },
    UpdateBranch: { updatePullRequestBranch: { pullRequest: { id: "PR_7" } } },
    ClosePull: { closePullRequest: { pullRequest: { id: "PR_7", state: "CLOSED" } } },
    ReopenPull: { reopenPullRequest: { pullRequest: { id: "PR_7", state: "OPEN" } } },
    MergePull: { mergePullRequest: { pullRequest: { id: "PR_7", state: "MERGED", mergedAt: "2026-11-29T10:00:00Z" } } },
    CreatePull: { createPullRequest: { pullRequest: rawPull({ id: "PR_12", number: 12, headRefName: "feat/x" }) } },
  };
}

interface Options {
  gql?: Record<string, Handler>;
  rest?: Record<string, (params: Record<string, unknown>) => { status?: number; data: unknown }>;
  gates?: RepoGateConfig[];
  login?: string;
}

/** Real core gateways over a recording transport, and a store that knows the signed-in person (githubId 7). */
async function fakeGitHub(o: Options = {}) {
  const handlers = { ...defaults(), ...o.gql };
  const calls: Call[] = [];
  const restCalls: { route: string; params: Record<string, unknown> }[] = [];
  const gql = (async (query: string, vars: Record<string, unknown> = {}) => {
    const match = /\b(query|mutation)\s+(\w+)/.exec(query);
    const op = match?.[2] ?? "?";
    calls.push({ op, mutation: match?.[1] === "mutation", vars });
    if (!(op in handlers)) throw new Error(`unexpected GraphQL operation ${op}`);
    const handler = handlers[op];
    const out = typeof handler === "function" ? (handler as (v: Record<string, unknown>) => unknown)(vars) : handler;
    if (out instanceof Error) throw out;
    return structuredClone(out);
  }) as GraphQLFn;
  const rest = (async (route: string, params: Record<string, unknown> = {}) => {
    restCalls.push({ route, params });
    const handler = o.rest?.[route];
    if (!handler) throw new Error(`unexpected REST ${route}`);
    const out = handler(params);
    return { status: out.status ?? 200, data: out.data, headers: {} };
  }) as RestFn;

  const gateways = createActingGateways({ gql, rest });
  const store = new MemoryStore();
  await store.upsertUser({
    githubId: 7,
    login: o.login ?? "mikey",
    tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
  const mutations = () => calls.filter((c) => c.mutation).map((c) => c.op);
  return { gateways, store, calls, restCalls, mutations };
}

/** pullRoutes alone, with the shared error mapping and a signed-in request, so a test sees only this plugin. */
async function start(o: Options = {}) {
  const { gateways, store, calls, restCalls, mutations } = await fakeGitHub(o);
  const app = Fastify();
  app.decorateRequest("githubId", null);
  app.addHook("onRequest", async (req) => {
    req.githubId = 7;
  });
  // The same mapping as routes/api/index.ts (DESIGN.md 5.5).
  app.setErrorHandler((err, _req, reply) => {
    const mapped = mapError(err);
    return reply.code(mapped.status).send(mapped.body);
  });
  await app.register(pullRoutes, {
    store,
    github: createFakeGitHubPort({ forUser: async () => gateways }),
    feed: {} as never,
    repoGates: o.gates ?? [POTOMAC],
  });

  const call = async (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: Record<string, unknown>) => {
    const res = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : {} };
  };
  const varsOf = (op: string) => calls.find((c) => c.op === op)?.vars;
  return { app, call, calls, restCalls, mutations, varsOf };
}

const ok = { visibilityConfirm: "PUBLIC" } as const;

describe("through the real app", () => {
  it("is registered behind the session, and reads REPO_GATES from the environment until the platform passes it", async () => {
    const saved = process.env.REPO_GATES;
    process.env.REPO_GATES = JSON.stringify([POTOMAC]);
    try {
      // Imported here, so a sibling module that fails to load breaks this test only.
      const { buildApp } = await import("../../app");
      const t = await fakeGitHub({ gql: { GetPull: pullAnswer(releasePull({ headRefName: "feat/export" })) } });
      const app = await buildApp({
        store: t.store,
        github: createFakeGitHubPort({ forUser: async () => t.gateways }),
        processor: {} as never,
        feed: {} as never,
        sessionSecret: "x".repeat(32),
        webhookSecret: "w",
        webUrl: "http://web",
        publicUrl: "http://api",
      });
      const url = `${BASE}/pulls/9/merge`;
      const payload = { method: "MERGE", expectedHeadOid: HEAD, confirm: "1.3.0", ...ok };
      expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(401);

      const sid = await t.store.createSession(7, 60_000);
      const res = await app.inject({ method: "POST", url, payload, cookies: { op_sid: app.signCookie(sid) } });
      expect(res.statusCode).toBe(422);
      expect(JSON.parse(res.body).gate).toBe("release-head");
      expect(t.mutations()).toEqual([]);
      await app.close();
    } finally {
      if (saved === undefined) delete process.env.REPO_GATES;
      else process.env.REPO_GATES = saved;
    }
  });
});

describe("GET /api/repos/:owner/:repo/pulls (the queue)", () => {
  it("sends the state, base and cursor filters, and returns the page with the gate configuration", async () => {
    const t = await start({
      gql: { ListPulls: { repository: { pullRequests: { nodes: [rawPull()], pageInfo: { hasNextPage: true, endCursor: "C2" } } } } },
    });
    const res = await t.call("GET", `${BASE}/pulls?state=merged&base=staging&cursor=C1`);
    expect(res.status).toBe(200);
    expect(t.varsOf("ListPulls")).toEqual({ owner: "Potomac-Solutions", name: "potomac-hq", states: ["MERGED"], baseRef: "staging", first: 25, after: "C1" });
    expect(res.body.nextCursor).toBe("C2");
    expect((res.body.items as { number: number; reviewDecision: string }[])[0]).toMatchObject({ number: 7, reviewDecision: "APPROVED" });
    expect(res.body.config).toEqual(POTOMAC);
  });

  it("defaults to open, sends no states for all, and has no configuration for an unconfigured repository", async () => {
    const page = { repository: { pullRequests: { nodes: [], pageInfo: NO_MORE } } };
    const t = await start({ gql: { ListPulls: page } });
    await t.call("GET", `${BASE}/pulls`);
    expect(t.calls[0]?.vars.states).toEqual(["OPEN"]);
    const other = await t.call("GET", "/api/repos/acme/widgets/pulls?state=all");
    expect(t.calls[1]?.vars.states).toBeNull();
    expect(other.body.config).toBeNull();
  });

  it("refuses an unknown state and a base with '..' with 400", async () => {
    const t = await start();
    expect((await t.call("GET", `${BASE}/pulls?state=draft`)).status).toBe(400);
    expect((await t.call("GET", `${BASE}/pulls?base=a..b`)).status).toBe(400);
    expect(t.calls).toHaveLength(0);
  });
});

describe("GET /api/repos/:owner/:repo/pulls/:number", () => {
  it("returns the detail with the visibility and whether the viewer wrote it", async () => {
    // GitHub's viewerDidAuthor and the signed-in login agree here, so the result holds whichever one is used.
    const t = await start({ login: "Ana", gql: { GetPull: pullAnswer(rawPull({ viewerDidAuthor: true })) } });
    const res = await t.call("GET", `${BASE}/pulls/7`);
    expect(res.status).toBe(200);
    expect(t.varsOf("GetPull")).toEqual({ owner: "Potomac-Solutions", name: "potomac-hq", number: 7 });
    expect(res.body).toMatchObject({ id: "PR_7", visibility: "PUBLIC", viewerDidAuthor: true, viewerLogin: "Ana", allowedMergeMethods: ["MERGE", "SQUASH"] });
  });

  it("takes viewerDidAuthor from GitHub, not from the stored login", async () => {
    // The stored login matches the author, but GitHub says this caller did not write it (and the reverse).
    const notMine = await start({ login: "ana", gql: { GetPull: pullAnswer(rawPull({ viewerDidAuthor: false })) } });
    expect((await notMine.call("GET", `${BASE}/pulls/7`)).body).toMatchObject({ viewerDidAuthor: false, viewerLogin: "ana", author: "ana" });
    const mine = await start({ login: "someone-else", gql: { GetPull: pullAnswer(rawPull({ viewerDidAuthor: true })) } });
    expect((await mine.call("GET", `${BASE}/pulls/7`)).body).toMatchObject({ viewerDidAuthor: true });
  });

  it("answers 404 when GitHub has no such pull request for the viewer", async () => {
    const t = await start({ gql: { GetPull: { repository: { pullRequest: null } } } });
    expect((await t.call("GET", `${BASE}/pulls/70`)).status).toBe(404);
  });

  it("answers 400 for a number that is not a positive integer", async () => {
    const t = await start();
    expect((await t.call("GET", `${BASE}/pulls/0`)).status).toBe(400);
    expect((await t.call("GET", `${BASE}/pulls/seven`)).status).toBe(400);
  });
});

describe("GET /api/repos/:owner/:repo/pulls/:number/gates", () => {
  it("builds GateInput facts for a feature PR without reading any file", async () => {
    const t = await start();
    const res = await t.call("GET", `${BASE}/pulls/7/gates`);
    const facts = res.body.facts as Record<string, unknown>;
    expect(facts).toMatchObject({
      baseRef: "staging",
      headRef: "feat/export",
      headRepository: "Potomac-Solutions/potomac-hq",
      allowedMethods: ["MERGE", "SQUASH"],
      viewerLogin: "mikey",
      viewerDidAuthor: false,
      changedFiles: ["src/a.ts", "CHANGELOG.md"],
      headVersion: null,
    });
    expect(facts.config).toEqual(POTOMAC);
    expect(t.calls.some((c) => c.op === "ReadFile")).toBe(false);
  });

  it("reads the version and changelog at the head commit for a release PR", async () => {
    const t = await start({ gql: { GetPull: pullAnswer(releasePull()) } });
    const res = await t.call("GET", `${BASE}/pulls/9/gates`);
    const expressions = t.calls.filter((c) => c.op === "ReadFile").map((c) => c.vars.expression);
    expect(expressions.sort()).toEqual([`${HEAD}:CHANGELOG.md`, `${HEAD}:package.json`]);
    expect(res.body.facts).toMatchObject({ headVersion: "1.3.0", headVersionHasEntries: true, mainUnreleasedHasEntries: false });
  });

  it("has no facts for a repository without a REPO_GATES entry", async () => {
    const t = await start({ gates: [] });
    expect((await t.call("GET", `${BASE}/pulls/7/gates`)).body).toEqual({ facts: null });
  });
});

describe("GET /api/repos/:owner/:repo/pulls/:number/files", () => {
  const route = "GET /repos/{owner}/{repo}/pulls/{pull_number}/files";

  it("reads patches through REST with the page and page size", async () => {
    const t = await start({
      rest: { [route]: () => ({ data: [{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }] }) },
    });
    const res = await t.call("GET", `${BASE}/pulls/7/files?page=2`);
    expect(res.status).toBe(200);
    expect(t.restCalls[0]).toEqual({ route, params: { owner: "Potomac-Solutions", repo: "potomac-hq", pull_number: 7, page: 2, per_page: 100 } });
    expect(res.body).toEqual([{ path: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }]);
  });

  it("refuses a page size above 100 with 400", async () => {
    const t = await start();
    expect((await t.call("GET", `${BASE}/pulls/7/files?perPage=101`)).status).toBe(400);
    expect(t.restCalls).toHaveLength(0);
  });
});

describe("POST /api/repos/:owner/:repo/pulls/:number/merge", () => {
  const merge = (over: Record<string, unknown> = {}) => ({ method: "SQUASH", expectedHeadOid: HEAD, ...ok, ...over });

  it("merges a passing feature PR into staging with expectedHeadOid", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/merge`, merge());
    expect(res).toEqual({ status: 200, body: { merged: true, mergedAt: "2026-11-29T10:00:00Z" } });
    expect(t.mutations()).toEqual(["MergePull"]);
    expect(t.varsOf("MergePull")).toEqual({ input: { pullRequestId: "PR_7", mergeMethod: "SQUASH", expectedHeadOid: HEAD } });
  });

  const failing: [string, Record<string, unknown>, string][] = [
    ["a base that is neither staging nor main", { baseRefName: "develop" }, "base-allowed"],
    ["a draft", { isDraft: true }, "not-draft"],
    [
      "a required check that failed",
      { statusCheckRollup: { state: "FAILURE", contexts: { pageInfo: NO_MORE, nodes: REQUIRED.map((n) => checkRun(n, n === "End-to-end tests" ? "FAILURE" : "SUCCESS")) } } },
      "checks",
    ],
    [
      "a required check that is still running",
      { statusCheckRollup: { state: "PENDING", contexts: { pageInfo: NO_MORE, nodes: REQUIRED.map((n) => checkRun(n, n === "Changelog gate" ? null : "SUCCESS")) } } },
      "checks",
    ],
    ["no CHANGELOG.md change", { files: { pageInfo: NO_MORE, nodes: [file("src/a.ts")] } }, "changelog"],
    ["merge conflicts", { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, "mergeable"],
    ["a blocked merge state", { mergeStateStatus: "BLOCKED" }, "merge-state"],
  ];
  for (const [what, over, gate] of failing) {
    it(`refuses ${what} with 422 and gate ${gate}, before any GitHub write`, async () => {
      const t = await start({ gql: { GetPull: pullAnswer(rawPull(over)) } });
      const res = await t.call("POST", `${BASE}/pulls/7/merge`, merge());
      expect(res.status).toBe(422);
      expect(res.body.gate).toBe(gate);
      expect(typeof res.body.error).toBe("string");
      expect(t.mutations()).toEqual([]);
    });
  }

  it("refuses a method the repository does not allow (merge-method)", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/merge`, merge({ method: "REBASE" }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("merge-method");
    expect(t.mutations()).toEqual([]);
  });

  it("never merges into main from a head other than staging: 422 release-head, before any GitHub write", async () => {
    for (const head of ["feat/export", "release", "main"]) {
      const t = await start({ gql: { GetPull: pullAnswer(releasePull({ headRefName: head })) } });
      const res = await t.call("POST", `${BASE}/pulls/9/merge`, merge({ method: "MERGE", confirm: "1.3.0" }));
      expect(res.status).toBe(422);
      expect(res.body.gate).toBe("release-head");
      expect(t.mutations()).toEqual([]);
    }
  });

  it("refuses a fork PR whose head is named staging (release-head)", async () => {
    const fork = releasePull({ isCrossRepository: true, headRepository: { nameWithOwner: "someone/potomac-hq" } });
    const t = await start({ gql: { GetPull: pullAnswer(fork) } });
    const res = await t.call("POST", `${BASE}/pulls/9/merge`, merge({ method: "MERGE", confirm: "1.3.0" }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("release-head");
    expect(t.mutations()).toEqual([]);
  });

  it("refuses a merge into main without the typed version with 400", async () => {
    const t = await start({ gql: { GetPull: pullAnswer(releasePull()) } });
    const res = await t.call("POST", `${BASE}/pulls/9/merge`, merge({ method: "MERGE" }));
    expect(res.status).toBe(400);
    expect(t.mutations()).toEqual([]);
  });

  it("refuses a typed version that differs from the head version with 422 confirm", async () => {
    const t = await start({ gql: { GetPull: pullAnswer(releasePull()) } });
    const res = await t.call("POST", `${BASE}/pulls/9/merge`, merge({ method: "MERGE", confirm: "1.2.0" }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("confirm");
    expect(t.mutations()).toEqual([]);
  });

  it("refuses a merge into main by someone outside mainMergers (main-merger)", async () => {
    const t = await start({ login: "ana", gql: { GetPull: pullAnswer(releasePull()) } });
    const res = await t.call("POST", `${BASE}/pulls/9/merge`, merge({ method: "MERGE", confirm: "1.3.0" }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("main-merger");
    expect(t.mutations()).toEqual([]);
  });

  it("refuses a release whose Unreleased section still has entries (release-version)", async () => {
    const unprepared = "# Changelog\n\n## [Unreleased]\n\n- Not shipped yet\n\n## [1.3.0] - 2026-11-28\n\n- Add the export button\n";
    const t = await start({
      gql: {
        GetPull: pullAnswer(releasePull()),
        ReadFile: readFiles({ [`${HEAD}:package.json`]: '{"version":"1.3.0"}', [`${HEAD}:CHANGELOG.md`]: unprepared }),
      },
    });
    const res = await t.call("POST", `${BASE}/pulls/9/merge`, merge({ method: "MERGE", confirm: "1.3.0" }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("release-version");
    expect(t.mutations()).toEqual([]);
  });

  it("merges staging into main for a main merger who typed the version", async () => {
    const t = await start({ gql: { GetPull: pullAnswer(releasePull()) } });
    const res = await t.call("POST", `${BASE}/pulls/9/merge`, merge({ method: "MERGE", confirm: "1.3.0" }));
    expect(res.status).toBe(200);
    expect(t.varsOf("MergePull")).toEqual({ input: { pullRequestId: "PR_9", mergeMethod: "MERGE", expectedHeadOid: HEAD } });
  });

  it("answers 409 when the head moved since the caller read it, before any GitHub write", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/merge`, merge({ expectedHeadOid: MOVED }));
    expect(res.status).toBe(409);
    expect(t.mutations()).toEqual([]);
  });

  it("answers 409 when GitHub reports that the head moved during the merge", async () => {
    const t = await start({ gql: { MergePull: new GraphQLRequestError(null, "Head branch was modified. Review and try the merge again.", 200) } });
    const res = await t.call("POST", `${BASE}/pulls/7/merge`, merge());
    expect(res.status).toBe(409);
  });

  it("passes GitHub's refusal on as 422 with its message", async () => {
    const t = await start({ gql: { MergePull: new GraphQLRequestError("UNPROCESSABLE", "Pull Request is not mergeable", 200) } });
    const res = await t.call("POST", `${BASE}/pulls/7/merge`, merge());
    expect(res).toEqual({ status: 422, body: { error: "Pull Request is not mergeable" } });
  });

  it("needs visibilityConfirm on a public repository (422 visibility), before any GitHub write", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/merge`, { method: "SQUASH", expectedHeadOid: HEAD });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("visibility");
    expect(t.mutations()).toEqual([]);
  });

  it("is default-deny for a repository without a REPO_GATES entry (422 config)", async () => {
    const t = await start({ gates: [] });
    const res = await t.call("POST", `${BASE}/pulls/7/merge`, merge());
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("config");
    expect(t.mutations()).toEqual([]);
  });

  it("refuses a bad method or head oid with 400 before reading GitHub", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/pulls/7/merge`, merge({ method: "FAST" }))).status).toBe(400);
    expect((await t.call("POST", `${BASE}/pulls/7/merge`, merge({ expectedHeadOid: "abc" }))).status).toBe(400);
    expect(t.calls).toHaveLength(0);
  });
});

describe("POST /api/repos/:owner/:repo/pulls/:number/reviews", () => {
  it("refuses to approve one's own pull request with a clear message, and sends no review", async () => {
    const t = await start({ gql: { PendingReview: { node: { id: "PR_7", viewerDidAuthor: true, reviews: { nodes: [] } } } } });
    const res = await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "APPROVE", ...ok });
    expect(res).toEqual({ status: 422, body: { error: "You cannot approve your own pull request", gate: "self-approval" } });
    expect(t.mutations()).toEqual([]);
  });

  it("needs a body for request changes and for a comment (400, no GitHub call)", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "REQUEST_CHANGES", ...ok })).status).toBe(400);
    expect((await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "COMMENT", body: "   ", ...ok })).status).toBe(400);
    expect(t.calls).toHaveLength(0);
  });

  it("submits a comment review as the viewer", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "COMMENT", body: "Looks close", ...ok });
    expect(res.status).toBe(201);
    expect(t.varsOf("AddReview")).toEqual({ input: { pullRequestId: "PR_7", event: "COMMENT", body: "Looks close" } });
  });

  it("approves without a body, and submits the pending review when one exists", async () => {
    const t = await start({ gql: { PendingReview: { node: { id: "PR_7", viewerDidAuthor: false, reviews: { nodes: [{ id: "PRR_9" }] } } } } });
    expect((await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "APPROVE", expectedHeadOid: HEAD, ...ok })).status).toBe(201);
    expect(t.mutations()).toEqual(["SubmitReview"]);
    expect(t.varsOf("SubmitReview")).toEqual({ input: { pullRequestReviewId: "PRR_9", event: "APPROVE" } });
  });

  it("sends the checked head to GitHub as commitOID, so a later push cannot take the approval", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "APPROVE", expectedHeadOid: HEAD, ...ok })).status).toBe(201);
    expect(t.varsOf("AddReview")).toEqual({ input: { pullRequestId: "PR_7", event: "APPROVE", commitOID: HEAD } });
  });

  it("refuses an approval of a head the reviewer has not seen (409)", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "APPROVE", expectedHeadOid: MOVED, ...ok });
    expect(res.status).toBe(409);
    expect(t.mutations()).toEqual([]);
  });

  it("needs visibilityConfirm on a public repository", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "COMMENT", body: "Hi" });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("visibility");
    expect(t.mutations()).toEqual([]);
  });

  it("does not need visibilityConfirm on a private repository", async () => {
    const t = await start({ gql: { RepoInfo: repoInfo({ visibility: "PRIVATE" }) } });
    expect((await t.call("POST", `${BASE}/pulls/7/reviews`, { event: "COMMENT", body: "Hi" })).status).toBe(201);
  });
});

describe("review threads", () => {
  it("adds an inline comment to a new pending review on the given line and side", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/threads`, { path: "src/a.ts", line: 12, side: "LEFT", body: "Why this?", ...ok });
    expect(res.status).toBe(201);
    expect(t.mutations()).toEqual(["AddReview", "AddThread"]);
    expect(t.varsOf("AddThread")).toEqual({ input: { pullRequestReviewId: "PRR_1", path: "src/a.ts", line: 12, side: "LEFT", body: "Why this?" } });
  });

  it("starts the pending review on the head the line was chosen on, and refuses a moved head (409)", async () => {
    const t = await start();
    const line = { path: "src/a.ts", line: 12, side: "LEFT", body: "Why this?", ...ok };
    expect((await t.call("POST", `${BASE}/pulls/7/threads`, { ...line, expectedHeadOid: MOVED })).status).toBe(409);
    expect(t.mutations()).toEqual([]);
    expect((await t.call("POST", `${BASE}/pulls/7/threads`, { ...line, expectedHeadOid: HEAD })).status).toBe(201);
    expect(t.varsOf("AddReview")).toEqual({ input: { pullRequestId: "PR_7", commitOID: HEAD } });
  });

  it("refuses a file that is not in the pull request (400) and a bad side (400)", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/pulls/7/threads`, { path: "elsewhere.ts", line: 1, side: "RIGHT", body: "x", ...ok })).status).toBe(400);
    expect((await t.call("POST", `${BASE}/pulls/7/threads`, { path: "src/a.ts", line: 1, side: "UP", body: "x", ...ok })).status).toBe(400);
    expect(t.mutations()).toEqual([]);
  });

  it("replies to a thread of this pull request", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/threads/PRRT_1/replies`, { body: "Done", ...ok });
    expect(res.status).toBe(201);
    expect(t.varsOf("ReplyThread")).toEqual({ input: { pullRequestReviewThreadId: "PRRT_1", body: "Done" } });
  });

  it("answers 404 for a thread that is not on this pull request, and writes nothing", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/pulls/7/threads/PRRT_OTHER/replies`, { body: "Done", ...ok })).status).toBe(404);
    expect((await t.call("PUT", `${BASE}/pulls/7/threads/PRRT_OTHER/resolved`, { resolved: true })).status).toBe(404);
    expect(t.mutations()).toEqual([]);
  });

  it("resolves and unresolves a thread", async () => {
    const t = await start();
    expect((await t.call("PUT", `${BASE}/pulls/7/threads/PRRT_1/resolved`, { resolved: true })).status).toBe(204);
    expect((await t.call("PUT", `${BASE}/pulls/7/threads/PRRT_1/resolved`, { resolved: false })).status).toBe(204);
    expect(t.mutations()).toEqual(["ResolveThread", "UnresolveThread"]);
    expect(t.varsOf("ResolveThread")).toEqual({ input: { threadId: "PRRT_1" } });
  });
});

describe("pull request actions", () => {
  it("requests reviewers with union true, and refuses an empty list with 400", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/pulls/7/review-requests`, { userIds: ["U_2", "U_3"] })).status).toBe(204);
    expect(t.varsOf("RequestReviews")).toEqual({ input: { pullRequestId: "PR_7", userIds: ["U_2", "U_3"], union: true } });
    expect((await t.call("POST", `${BASE}/pulls/7/review-requests`, { userIds: [] })).status).toBe(400);
  });

  it("toggles draft in both directions", async () => {
    const t = await start();
    expect((await t.call("PUT", `${BASE}/pulls/7/draft`, { draft: true })).status).toBe(204);
    expect((await t.call("PUT", `${BASE}/pulls/7/draft`, { draft: false })).status).toBe(204);
    expect(t.mutations()).toEqual(["ConvertToDraft", "MarkReady"]);
  });

  it("closes and reopens, and refuses a merged pull request with 422", async () => {
    const t = await start();
    expect((await t.call("PUT", `${BASE}/pulls/7/state`, { state: "CLOSED" })).status).toBe(204);
    expect((await t.call("PUT", `${BASE}/pulls/7/state`, { state: "OPEN" })).status).toBe(204);
    expect(t.mutations()).toEqual(["ClosePull", "ReopenPull"]);

    const merged = await start({ gql: { GetPull: pullAnswer(rawPull({ state: "MERGED" })) } });
    expect((await merged.call("PUT", `${BASE}/pulls/7/state`, { state: "OPEN" })).status).toBe(422);
    expect(merged.mutations()).toEqual([]);
  });

  it("updates a feature branch with expectedHeadOid where branch writes are allowed", async () => {
    const t = await start({ gates: [BRANCHES_ALLOWED] });
    expect((await t.call("POST", `${BASE}/pulls/7/update-branch`, { expectedHeadOid: HEAD })).status).toBe(204);
    expect(t.varsOf("UpdateBranch")).toEqual({ input: { pullRequestId: "PR_7", expectedHeadOid: HEAD } });
  });

  it("refuses to update staging from main (422 update-branch), before any GitHub write", async () => {
    const t = await start({ gates: [BRANCHES_ALLOWED], gql: { GetPull: pullAnswer(releasePull()) } });
    const res = await t.call("POST", `${BASE}/pulls/9/update-branch`, { expectedHeadOid: HEAD });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("update-branch");
    expect(t.mutations()).toEqual([]);
  });

  it("refuses an update where REPO_GATES denies branch writes (rule 29)", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls/7/update-branch`, { expectedHeadOid: HEAD });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("deny-writes");
    expect(t.mutations()).toEqual([]);
  });

  it("applies the gates when the path uses a former name that GitHub still resolves to the gated repository", async () => {
    // The path is a pre-rename owner; GitHub answers with the canonical pull request URL.
    const denied = await start();
    const res = await denied.call("POST", "/api/repos/Old-Potomac/potomac-hq/pulls/7/update-branch", { expectedHeadOid: HEAD });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("deny-writes");
    expect(denied.mutations()).toEqual([]);

    const release = await start({ gates: [BRANCHES_ALLOWED], gql: { GetPull: pullAnswer(releasePull()) } });
    const fromMain = await release.call("POST", "/api/repos/old-potomac/HQ-renamed/pulls/9/update-branch", { expectedHeadOid: HEAD });
    expect(fromMain.status).toBe(422);
    expect(fromMain.body.gate).toBe("update-branch");
    expect(release.mutations()).toEqual([]);
  });

  it("replaces labels and sets or clears the milestone (D46), with visibilityConfirm on a public repository", async () => {
    const t = await start({ gql: { UpdatePullMeta: { updatePullRequest: { pullRequest: { id: "PR_7" } } } } });
    const labels = await t.call("PATCH", `${BASE}/pulls/7`, { labelIds: ["LA_1", "LA_2"], ...ok });
    expect(labels.status).toBe(204);
    expect(t.varsOf("UpdatePullMeta")).toEqual({ input: { pullRequestId: "PR_7", labelIds: ["LA_1", "LA_2"] } });
    expect((await t.call("PATCH", `${BASE}/pulls/7`, { milestoneId: null, ...ok })).status).toBe(204);
    expect(t.calls.filter((c) => c.op === "UpdatePullMeta").at(-1)?.vars).toEqual({ input: { pullRequestId: "PR_7", milestoneId: null } });
  });

  it("refuses a label change on a public repository without visibilityConfirm, and an empty change, before any write", async () => {
    const t = await start({ gql: { UpdatePullMeta: { updatePullRequest: { pullRequest: { id: "PR_7" } } } } });
    const unconfirmed = await t.call("PATCH", `${BASE}/pulls/7`, { labelIds: ["LA_1"] });
    expect(unconfirmed.status).toBe(422);
    expect(unconfirmed.body.gate).toBe("visibility");
    expect((await t.call("PATCH", `${BASE}/pulls/7`, { ...ok })).status).toBe(400);
    expect(t.mutations()).toEqual([]);
  });

  it("applies labels on a repository whose REPO_GATES deny label definitions: denyWrites covers the repository's label set, as on issues", async () => {
    const t = await start({ gql: { RepoInfo: repoInfo({ visibility: "PRIVATE" }), UpdatePullMeta: { updatePullRequest: { pullRequest: { id: "PR_7" } } } } });
    expect((await t.call("PATCH", `${BASE}/pulls/7`, { labelIds: [] })).status).toBe(204);
    expect(t.mutations()).toEqual(["UpdatePullMeta"]);
  });

  it("answers 409 for an update when the head moved", async () => {
    const t = await start({ gates: [BRANCHES_ALLOWED] });
    expect((await t.call("POST", `${BASE}/pulls/7/update-branch`, { expectedHeadOid: MOVED })).status).toBe(409);
    expect(t.mutations()).toEqual([]);
  });
});

describe("POST /api/repos/:owner/:repo/pulls", () => {
  const create = (over: Record<string, unknown> = {}) => ({ title: "feat: export", baseRef: "staging", headRef: "feat/x", ...ok, ...over });

  it("opens a pull request into staging as the viewer", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls`, create({ body: "Adds export" }));
    expect(res.status).toBe(201);
    expect(t.varsOf("CreatePull")).toEqual({
      input: { repositoryId: "R_1", title: "feat: export", body: "Adds export", baseRefName: "staging", headRefName: "feat/x", draft: false },
    });
  });

  it("refuses a pull request into main from any head but staging (422 release-head)", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/pulls`, create({ baseRef: "main" }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("release-head");
    expect(t.mutations()).toEqual([]);
  });

  it("is default-deny into the default branch of an unconfigured repository (422 config)", async () => {
    const t = await start({ gates: [] });
    const res = await t.call("POST", `${BASE}/pulls`, create({ baseRef: "main" }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("config");
    expect(t.mutations()).toEqual([]);
  });

  it("needs visibilityConfirm on a public repository, and refuses a title with a line break", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/pulls`, create({ visibilityConfirm: undefined }))).status).toBe(422);
    expect((await t.call("POST", `${BASE}/pulls`, create({ title: "feat: a\nCo-authored-by: x" }))).status).toBe(400);
    expect(t.mutations()).toEqual([]);
  });
});

describe("GET /api/repos/:owner/:repo/checks", () => {
  const branchChecks = (vars: Record<string, unknown>) => ({
    repository: {
      ref: {
        target: {
          oid: HEAD,
          statusCheckRollup: {
            contexts: {
              nodes: [
                { __typename: "CheckRun", name: `Run on ${String(vars.ref)}`, conclusion: "SUCCESS", url: "https://github.com/run/1", checkSuite: { app: { databaseId: 15368 } } },
                { __typename: "StatusContext", context: "deploy/preview", state: "PENDING", targetUrl: null },
              ],
            },
          },
        },
      },
    },
  });

  it("reads the staging branch by default for a configured repository", async () => {
    const t = await start({ gql: { BranchChecks: branchChecks } });
    const res = await t.call("GET", `${BASE}/checks`);
    expect(res.status).toBe(200);
    expect(t.varsOf("BranchChecks")).toEqual({ owner: "Potomac-Solutions", name: "potomac-hq", ref: "refs/heads/staging" });
    expect(res.body).toEqual({
      headOid: HEAD,
      checks: [
        { name: "Run on refs/heads/staging", kind: "CHECK_RUN", state: "SUCCESS", url: "https://github.com/run/1", appId: 15368 },
        { name: "deploy/preview", kind: "STATUS", state: "PENDING", url: null, appId: null },
      ],
    });
  });

  it("reads the given ref, or the default branch of an unconfigured repository, and refuses '..'", async () => {
    const t = await start({ gql: { BranchChecks: branchChecks } });
    await t.call("GET", `${BASE}/checks?ref=main`);
    expect(t.calls.at(-1)?.vars.ref).toBe("refs/heads/main");
    const other = await start({ gates: [], gql: { BranchChecks: branchChecks } });
    await other.call("GET", `${BASE}/checks`);
    expect(other.calls.map((c) => c.op)).toEqual(["RepoInfo", "BranchChecks"]);
    expect(other.calls.at(-1)?.vars.ref).toBe("refs/heads/main");
    expect((await t.call("GET", `${BASE}/checks?ref=a..b`)).status).toBe(400);
  });
});

describe("GET /api/repos/:owner/:repo/reviewer-suggestions", () => {
  it("searches the repository's assignable users", async () => {
    const t = await start({ gql: { AssignableUsers: { repository: { assignableUsers: { nodes: [{ id: "U_2", login: "bo" }] } } } } });
    const res = await t.call("GET", `${BASE}/reviewer-suggestions?q=b`);
    expect(res.body).toEqual({ users: [{ id: "U_2", login: "bo" }] });
    expect(t.varsOf("AssignableUsers")).toEqual({ owner: "Potomac-Solutions", name: "potomac-hq", query: "b", first: 20 });
  });
});
