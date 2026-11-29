import { createActingGateways, type GraphQLFn, type RepoGateConfig, type RestFn } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { createFakeGitHubPort } from "../../testing/fake-github";
import { pullRoutes } from "./pulls";
import { mapError } from "./shared";

// The release view, the release PR and the changelog PR (DESIGN.md 3.6 and 5.6), through the real core
// gateways over a recording GraphQL transport. No test here sends a merge.

const BASE_OID = "c".repeat(40);
const STAGING_OID = "d".repeat(40);
const MAIN_OID = "e".repeat(40);
const POTOMAC: RepoGateConfig = {
  repository: "Potomac-Solutions/potomac-hq",
  stagingBranch: "staging",
  mainBranch: "main",
  requiredChecks: ["Changelog gate"],
  changelogFile: "CHANGELOG.md",
  versionFile: "package.json",
  dependabotExempt: true,
  checkAppId: 15368,
  mainMergers: ["mikey"],
  denyWrites: ["labels", "milestones", "branches", "settings"],
  denyAutomation: true,
};
const BASE = "/api/repos/Potomac-Solutions/potomac-hq";
const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n- Add the export button\n\n## [1.2.0] - 2026-11-01\n\n- Ship the board\n";

const summary = (over: Record<string, unknown> = {}) => ({
  id: "PR_30",
  number: 30,
  title: "feat: add the share link",
  url: "https://github.com/Potomac-Solutions/potomac-hq/pull/30",
  state: "OPEN",
  isDraft: false,
  headRefName: "feat/share-link",
  baseRefName: "staging",
  headRefOid: BASE_OID,
  isCrossRepository: false,
  reviewDecision: null,
  mergeable: "UNKNOWN",
  mergeStateStatus: "UNKNOWN",
  updatedAt: "2026-11-29T00:00:00Z",
  author: { login: "mikey" },
  headRepository: { nameWithOwner: "Potomac-Solutions/potomac-hq" },
  statusCheckRollup: null,
  labels: { nodes: [] },
  milestone: null,
  assignees: { nodes: [] },
  ...over,
});

type Handler = unknown | ((vars: Record<string, unknown>) => unknown);

function defaults(): Record<string, Handler> {
  return {
    RepoInfo: {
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
      },
    },
    // Changelog PR steps (core pulls.ts createChangelogPr).
    ChangelogBaseOid: { repository: { ref: { target: { oid: BASE_OID } } } },
    ChangelogFileAtOid: { repository: { object: { file: { object: { text: CHANGELOG } } } } },
    CreateRef: { createRef: { ref: { name: "refs/heads/feat/share-link" } } },
    CreateCommitOnBranch: { createCommitOnBranch: { commit: { oid: "f".repeat(40) } } },
    CreatePull: (vars: Record<string, unknown>) => {
      const input = vars.input as { title: string; baseRefName: string; headRefName: string };
      return { createPullRequest: { pullRequest: summary({ title: input.title, baseRefName: input.baseRefName, headRefName: input.headRefName }) } };
    },
    // Release status and release PR reads (core releases.ts).
    RefOid: (vars: Record<string, unknown>) => ({
      repository: { ref: { target: { oid: vars.ref === "refs/heads/staging" ? STAGING_OID : MAIN_OID } } },
    }),
    ReadFile: (vars: Record<string, unknown>) => {
      const files: Record<string, string> = {
        [`${STAGING_OID}:package.json`]: '{"version":"1.3.0"}',
        [`${MAIN_OID}:package.json`]: '{"version":"1.2.0"}',
        [`${STAGING_OID}:CHANGELOG.md`]: CHANGELOG,
      };
      const text = files[String(vars.expression)];
      return { repository: { object: text === undefined ? null : { __typename: "Blob", isBinary: false, text } } };
    },
    CompareRefs: { repository: { ref: { compare: { aheadBy: 4, behindBy: 2 } } } },
    FindOpenPull: { repository: { pullRequests: { nodes: [] } } },
    ListDeployments: {
      repository: {
        deployments: {
          nodes: [{ environment: "production", createdAt: "2026-11-20T00:00:00Z", latestStatus: { state: "SUCCESS", environmentUrl: "https://example.test" } }],
        },
      },
    },
  };
}

async function start(o: { gql?: Record<string, Handler>; gates?: RepoGateConfig[] } = {}) {
  const handlers = { ...defaults(), ...o.gql };
  const calls: { op: string; mutation: boolean; vars: Record<string, unknown> }[] = [];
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
  const rest = (async (route: string) => {
    throw new Error(`unexpected REST ${route}`);
  }) as RestFn;
  const gateways = createActingGateways({ gql, rest });
  const store = new MemoryStore();
  await store.upsertUser({
    githubId: 7,
    login: "mikey",
    tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
  const app = Fastify();
  app.decorateRequest("githubId", null);
  app.addHook("onRequest", async (req) => {
    req.githubId = 7;
  });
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
  const call = async (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) => {
    const res = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : {} };
  };
  return { call, calls, ops: () => calls.map((c) => c.op), mutations: () => calls.filter((c) => c.mutation).map((c) => c.op) };
}

const changelogPr = (over: Record<string, unknown> = {}) => ({
  title: "feat: add the share link",
  body: "Adds a share link to the board.",
  line: "Add a share link to the board",
  branch: "feat/share-link",
  visibilityConfirm: "PUBLIC",
  ...over,
});

describe("POST /api/repos/:owner/:repo/changelog-prs", () => {
  it("runs the changelog PR steps in order against staging, with expectedHeadOid, and never merges", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/changelog-prs`, changelogPr());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ number: 30, baseRef: "staging", headRef: "feat/share-link" });

    // The file is read and the line inserted before the branch exists (core-c deviation), so a bad changelog
    // leaves no orphan branch. The repository read gives the node id and the visibility.
    expect(t.ops()).toEqual(["RepoInfo", "ChangelogBaseOid", "ChangelogFileAtOid", "CreateRef", "CreateCommitOnBranch", "CreatePull"]);
    expect(t.mutations()).not.toContain("MergePull");

    const calls = Object.fromEntries(t.calls.map((c) => [c.op, c.vars]));
    expect(calls.ChangelogBaseOid).toEqual({ owner: "Potomac-Solutions", name: "potomac-hq", ref: "refs/heads/staging" });
    expect(calls.CreateRef).toEqual({ input: { repositoryId: "R_1", name: "refs/heads/feat/share-link", oid: BASE_OID } });
    const commit = (calls.CreateCommitOnBranch as { input: Record<string, unknown> }).input;
    expect(commit.expectedHeadOid).toBe(BASE_OID);
    expect(commit.branch).toEqual({ repositoryNameWithOwner: "Potomac-Solutions/potomac-hq", branchName: "feat/share-link" });
    // The commit subject is the title alone: no body, so no trailers and no co-author lines.
    expect(commit.message).toEqual({ headline: "feat: add the share link" });
    const additions = (commit.fileChanges as { additions: { path: string; contents: string }[] }).additions;
    expect(additions).toHaveLength(1);
    expect(additions[0]?.path).toBe("CHANGELOG.md");
    const written = Buffer.from(additions[0]!.contents, "base64").toString("utf8");
    expect(written).toContain("## [Unreleased]\n\n- Add the export button\n- Add a share link to the board\n\n## [1.2.0]");
    expect(calls.CreatePull).toMatchObject({ input: { repositoryId: "R_1", baseRefName: "staging", headRefName: "feat/share-link" } });
  });

  it("answers 404 when the repository has no changelog file configured, or no entry at all", async () => {
    const noFile = await start({ gates: [{ ...POTOMAC, changelogFile: null }] });
    expect((await noFile.call("POST", `${BASE}/changelog-prs`, changelogPr())).status).toBe(404);
    expect(noFile.calls).toHaveLength(0);
    const none = await start({ gates: [] });
    expect((await none.call("POST", `${BASE}/changelog-prs`, changelogPr())).status).toBe(404);
    expect(none.calls).toHaveLength(0);
  });

  it("refuses a changelog line with a line break, or one starting with # or [, with 400 before reading GitHub", async () => {
    const t = await start();
    for (const line of ["Two\nlines", "Windows\r\nline", "# Heading", "  ## Heading", "[1.4.0] - today"]) {
      expect((await t.call("POST", `${BASE}/changelog-prs`, changelogPr({ line }))).status).toBe(400);
    }
    expect(t.calls).toHaveLength(0);
  });

  it("refuses a branch outside feat, fix, chore or docs and a title without a type prefix or naming the app", async () => {
    const t = await start();
    for (const over of [
      { branch: "feature/share" },
      { branch: "feat/Share" },
      { branch: "feat/../main" },
      { title: "Add the share link" },
      { title: "feat: add it\n\nCo-authored-by: someone" },
      { title: "feat: add the share link via open.project" },
    ]) {
      expect((await t.call("POST", `${BASE}/changelog-prs`, changelogPr(over))).status).toBe(400);
    }
    expect(t.calls).toHaveLength(0);
  });

  it("needs visibilityConfirm on a public repository and creates no branch without it", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/changelog-prs`, changelogPr({ visibilityConfirm: undefined }));
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("visibility");
    expect(t.mutations()).toEqual([]);
  });

  it("refuses a changelog without an Unreleased heading (422 changelog) and creates no branch", async () => {
    const t = await start({ gql: { ChangelogFileAtOid: { repository: { object: { file: { object: { text: "# Changelog\n\n## [1.2.0]\n\n- x\n" } } } } } } });
    const res = await t.call("POST", `${BASE}/changelog-prs`, changelogPr());
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("changelog");
    expect(t.mutations()).toEqual([]);
  });
});

describe("GET /api/repos/:owner/:repo/release", () => {
  it("reports staging against main, versions, unreleased entries, deployments and visibility", async () => {
    const t = await start();
    const res = await t.call("GET", `${BASE}/release`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      staging: { oid: STAGING_OID, version: "1.3.0" },
      main: { oid: MAIN_OID, version: "1.2.0" },
      aheadBy: 4,
      behindBy: 2,
      unreleased: ["Add the export button"],
      openReleasePr: null,
      deployments: [{ environment: "production", state: "SUCCESS", createdAt: "2026-11-20T00:00:00Z", url: "https://example.test" }],
      visibility: "PUBLIC",
    });
    expect(t.calls.find((c) => c.op === "CompareRefs")?.vars).toMatchObject({ base: "main", head: "staging" });
    expect(t.mutations()).toEqual([]);
  });

  it("answers 404 for a repository without a REPO_GATES entry, without reading GitHub", async () => {
    const t = await start({ gates: [] });
    expect((await t.call("GET", `${BASE}/release`)).status).toBe(404);
    expect(t.calls).toHaveLength(0);
  });
});

describe("POST /api/repos/:owner/:repo/release-pr", () => {
  it("opens staging into main titled with the staging version when the typed version matches", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/release-pr`, { confirm: "1.3.0", visibilityConfirm: "PUBLIC" });
    expect(res.status).toBe(201);
    expect(t.calls.find((c) => c.op === "CreatePull")?.vars).toEqual({
      input: { repositoryId: "R_1", title: "Release 1.3.0", body: "- Add the export button", baseRefName: "main", headRefName: "staging", draft: false },
    });
    expect(t.mutations()).toEqual(["CreatePull"]);
  });

  it("refuses a typed version that does not match the staging version (422 confirm), before any write", async () => {
    const t = await start();
    const res = await t.call("POST", `${BASE}/release-pr`, { confirm: "1.2.0", visibilityConfirm: "PUBLIC" });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("confirm");
    expect(t.mutations()).toEqual([]);
  });

  it("refuses a second release PR while one is open (422 open)", async () => {
    const t = await start({ gql: { FindOpenPull: { repository: { pullRequests: { nodes: [summary({ number: 25, baseRefName: "main", headRefName: "staging" })] } } } } });
    const res = await t.call("POST", `${BASE}/release-pr`, { confirm: "1.3.0", visibilityConfirm: "PUBLIC" });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("open");
    expect(t.mutations()).toEqual([]);
  });

  it("needs the confirm (400) and visibilityConfirm on a public repository (422)", async () => {
    const t = await start();
    expect((await t.call("POST", `${BASE}/release-pr`, { visibilityConfirm: "PUBLIC" })).status).toBe(400);
    const res = await t.call("POST", `${BASE}/release-pr`, { confirm: "1.3.0" });
    expect(res.status).toBe(422);
    expect(res.body.gate).toBe("visibility");
    expect(t.mutations()).toEqual([]);
  });

  it("answers 404 without a REPO_GATES entry", async () => {
    const t = await start({ gates: [] });
    expect((await t.call("POST", `${BASE}/release-pr`, { confirm: "1.3.0", visibilityConfirm: "PUBLIC" })).status).toBe(404);
    expect(t.calls).toHaveLength(0);
  });
});
