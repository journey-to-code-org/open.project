// Wave 2 fixtures: a real MemoryStore and hand-written gateway fakes (vi.fn) for pull requests, discussions,
// repositories and projects. Nothing here talks to GitHub or Discord.
import type { ActingGateways, DiscussionDetail, Project, ProjectItem, PullDetail, ReleaseInfo, RepoGateConfig, RepoInfo } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { vi } from "vitest";
import { createDraftStore } from "./draft-store";
import type { DiscordDeps } from "./interactions";

export const HEAD = "a".repeat(40);
export const NEW_HEAD = "b".repeat(40);
export const REPO_NODE = "R_1";

export function repoInfo(over: Partial<RepoInfo> = {}): RepoInfo {
  return {
    id: REPO_NODE,
    owner: "o",
    name: "r",
    nameWithOwner: "o/r",
    visibility: "PUBLIC",
    defaultBranch: "main",
    archived: false,
    viewerPermission: "WRITE",
    hasDiscussionsEnabled: true,
    hasIssuesEnabled: true,
    ...over,
  } as RepoInfo;
}

export function pullDetail(over: Partial<PullDetail> = {}): PullDetail {
  return {
    id: "PR_1",
    number: 5,
    title: "Add feature",
    url: "https://github.com/o/r/pull/5",
    state: "OPEN",
    isDraft: false,
    author: "alice",
    baseRef: "staging",
    headRef: "feat/x",
    headOid: HEAD,
    isCrossRepository: false,
    headRepository: "o/r",
    reviewDecision: "REVIEW_REQUIRED",
    checksState: "SUCCESS",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    updatedAt: "2026-11-28T00:00:00Z",
    labels: [],
    milestone: null,
    assignees: [],
    body: "",
    reviewRequests: [],
    latestReviews: [],
    threads: [],
    viewerPendingReviewId: null,
    files: [],
    checks: { headOid: HEAD, checks: [{ name: "ci", kind: "CHECK_RUN", state: "SUCCESS", url: null, appId: 15368 }] },
    commits: 1,
    projectItems: [],
    allowedMergeMethods: ["SQUASH", "MERGE"],
    viewerDidAuthor: false,
    ...over,
  };
}

export function gateConfig(over: Partial<RepoGateConfig> = {}): RepoGateConfig {
  return {
    repository: "o/r",
    stagingBranch: "staging",
    mainBranch: "main",
    requiredChecks: ["ci"],
    changelogFile: "CHANGELOG.md",
    versionFile: "package.json",
    dependabotExempt: true,
    checkAppId: 15368,
    mainMergers: ["owner"],
    denyWrites: [],
    denyAutomation: true,
    ...over,
  };
}

export function discussionDetail(over: Partial<DiscussionDetail> = {}): DiscussionDetail {
  return {
    id: "D_1",
    number: 3,
    title: "Which day?",
    url: "https://github.com/o/r/discussions/3",
    state: "OPEN",
    answered: false,
    category: { id: "CAT_1", name: "General", emoji: "💬", isAnswerable: false },
    author: "alice",
    updatedAt: "2026-11-28T00:00:00Z",
    commentCount: 2,
    hasPoll: true,
    body: "",
    comments: [],
    commentsNextCursor: null,
    poll: {
      id: "POLL_1",
      question: "Best day?",
      totalVotes: 3,
      viewerHasVoted: false,
      viewerCanVote: true,
      options: [
        { id: "OPT_1", text: "Monday", votes: 2, viewerHasVoted: false },
        { id: "OPT_2", text: "Friday", votes: 1, viewerHasVoted: false },
      ],
    },
    ...over,
  };
}

export interface GwOptions {
  repo?: Partial<RepoInfo>;
  /** Per-repository visibility by "owner/name"; overrides `repo.visibility` for that name. */
  visibilityByRepo?: Record<string, "PUBLIC" | "PRIVATE" | "INTERNAL">;
  pr?: PullDetail | null;
  discussion?: DiscussionDetail;
  files?: string[];
  project?: Project;
  item?: ProjectItem;
  /** What getReleaseByNodeId answers (D45). Undefined: a published v1.3.0 release of REPO_NODE. */
  release?: ReleaseInfo | null;
}

export function releaseInfo(over: Partial<ReleaseInfo> = {}): ReleaseInfo {
  return {
    id: "RE_1",
    name: "Spring cleaning",
    tagName: "v1.3.0",
    url: "https://github.com/o/r/releases/tag/v1.3.0",
    isDraft: false,
    isPrerelease: false,
    isLatest: true,
    publishedAt: "2026-12-01T00:00:00Z",
    repositoryId: REPO_NODE,
    ...over,
  };
}

/** Gateways shaped like ActingGateways, every method a vi.fn. */
export function gateways(o: GwOptions = {}) {
  let discussion = o.discussion ?? discussionDetail();
  const repos = {
    getRepo: vi.fn(async (owner: string, name: string) => {
      const full = `${owner}/${name}`;
      const vis = o.visibilityByRepo?.[full];
      return repoInfo({ owner, name, nameWithOwner: full, ...o.repo, ...(vis ? { visibility: vis } : {}) });
    }),
    getReleaseByNodeId: vi.fn(async () => (o.release === undefined ? releaseInfo() : o.release)),
  };
  const pulls = {
    getByNodeId: vi.fn(async () => (o.pr === undefined ? pullDetail() : o.pr)),
    get: vi.fn(async () => o.pr ?? pullDetail()),
    list: vi.fn(async () => ({ items: [o.pr ?? pullDetail()], nextCursor: null })),
    files: vi.fn(async (_o: string, _n: string, _num: number, page: number) =>
      page === 1 ? (o.files ?? ["CHANGELOG.md", "src/x.ts"]).map((path) => ({ path, status: "modified", additions: 1, deletions: 0, patch: null })) : [],
    ),
    submitReview: vi.fn(async () => {}),
    merge: vi.fn(async () => ({ mergedAt: "2026-11-29T00:00:00Z" })),
  };
  const discussions = {
    get: vi.fn(async () => discussion),
    vote: vi.fn(async (optionId: string) => {
      const poll = discussion.poll!;
      discussion = {
        ...discussion,
        poll: {
          ...poll,
          totalVotes: poll.totalVotes + 1,
          viewerHasVoted: true,
          options: poll.options.map((x) => (x.id === optionId ? { ...x, votes: x.votes + 1 } : x)),
        },
      };
    }),
    categories: vi.fn(async () => [
      { id: "CAT_Q", name: "Q&A", emoji: "🙏", isAnswerable: true },
      { id: "CAT_1", name: "General", emoji: "💬", isAnswerable: false },
    ]),
    create: vi.fn(async (_repoId: string, input: { title: string }) => ({ ...discussionDetail(), number: 9, title: input.title, url: "https://github.com/o/r/discussions/9" })),
  };
  const projects = {
    getProject: vi.fn(async () => o.project),
    getProjectOwner: vi.fn(async () => "o"),
    getItem: vi.fn(async () => ({ ...o.item, project: { id: "P1", title: "Roadmap", url: "u" } })),
  };
  return { repos, pulls, discussions, projects } as unknown as ActingGateways & {
    repos: typeof repos;
    pulls: typeof pulls;
    discussions: typeof discussions;
    projects: typeof projects;
  };
}

/** Discord deps over a MemoryStore: d1 is linked to GitHub user 7 (login "bob"), channel c1 tracks o/r. */
export async function memoryDeps(o: { gw?: ReturnType<typeof gateways>; repoGates?: RepoGateConfig[]; mapRepo?: boolean; clock?: { t: number } } = {}) {
  const clock = o.clock ?? { t: Date.UTC(2026, 10, 29, 12) };
  const store = new MemoryStore(() => clock.t);
  await store.linkDiscord("d1", 7);
  await store.upsertUser({ githubId: 7, login: "bob", tokens: { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null } });
  if (o.mapRepo !== false) {
    await store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: REPO_NODE, defaultCategoryId: null, linkedBy: 7 });
  }
  const gw = o.gw ?? gateways();
  const deps: DiscordDeps = {
    store,
    forUser: vi.fn(async () => gw),
    installationIdForOwner: vi.fn(async () => 99),
    viewerCanRead: vi.fn(async () => true),
    publicUrl: "https://op.example",
    now: () => clock.t,
    drafts: createDraftStore(() => clock.t),
    repoGates: o.repoGates ?? [gateConfig()],
  };
  return { deps, store, gw, clock };
}

export const button = (customId: string, userId = "d1") => ({ kind: "button" as const, customId, channelId: "c1", messageId: "m1", userId });
export const modal = (customId: string, fields: Record<string, string>, userId = "d1") => ({ kind: "modal" as const, customId, fields, channelId: "c1", userId });

/** All custom ids on a reply's buttons. */
export function customIds(r: { components?: { buttons: { customId?: string }[] }[] }): string[] {
  return (r.components ?? []).flatMap((row) => row.buttons.map((b) => b.customId).filter((id): id is string => !!id));
}
