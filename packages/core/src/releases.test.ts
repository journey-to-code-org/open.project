import { describe, expect, it, vi } from "vitest";
import type { RepoGateConfig } from "./gates";
import { openReleasePr, releaseStatus } from "./releases";
import type { PullGateway, PullSummary } from "./pulls";
import type { DeploymentInfo, RepoGateway } from "./repos";
import { GateFailedError } from "./types";

const config: RepoGateConfig = {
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

const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n- Add the export button\n- Fix the login redirect\n\n## [1.2.0] - 2026-11-01\n\n- Ship the board\n";

/** Fake reads keyed by the arguments the code passes, so each test can see exactly what was asked. */
function fakeRepos(over: { refOid?: unknown; readFile?: unknown; compare?: unknown; deployments?: unknown; getRepo?: unknown } = {}) {
  const files: Record<string, string | null> = {
    "STAGING_OID:CHANGELOG.md": CHANGELOG,
    "STAGING_OID:package.json": '{"version":"1.3.0"}',
    "MAIN_OID:package.json": '{"version":"1.2.0"}',
  };
  const repos = {
    refOid: (over.refOid ?? vi.fn(async (_o: string, _n: string, ref: string) => (ref === "refs/heads/staging" ? "STAGING_OID" : "MAIN_OID"))) as ReturnType<typeof vi.fn>,
    readFile: (over.readFile ?? vi.fn(async (_o: string, _n: string, ref: string, path: string) => files[`${ref}:${path}`] ?? null)) as ReturnType<typeof vi.fn>,
    compare: (over.compare ?? vi.fn(async () => ({ aheadBy: 4, behindBy: 2 }))) as ReturnType<typeof vi.fn>,
    deployments: (over.deployments ?? vi.fn(async (): Promise<DeploymentInfo[]> => [{ environment: "production", state: "SUCCESS", createdAt: "2026-11-01T00:00:00Z", url: null }])) as ReturnType<typeof vi.fn>,
    getRepo: (over.getRepo ?? vi.fn(async () => ({ id: "R1" }))) as ReturnType<typeof vi.fn>,
  };
  return repos;
}

function fakePulls(over: { findOpen?: PullSummary | null; create?: PullSummary } = {}) {
  return {
    findOpen: vi.fn(async () => over.findOpen ?? null),
    create: vi.fn(async (): Promise<PullSummary> => over.create ?? ({ number: 30 } as PullSummary)),
  };
}

describe("releaseStatus", () => {
  it("reports ahead and behind counts, versions, unreleased entries, the open release PR and deployments", async () => {
    const repos = fakeRepos();
    const openPr = { number: 25, title: "Release 1.3.0" } as PullSummary;
    const pulls = fakePulls({ findOpen: openPr });

    const status = await releaseStatus({ repos, pulls } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "Potomac-Solutions", "potomac-hq");

    expect(repos.compare).toHaveBeenCalledWith("Potomac-Solutions", "potomac-hq", "main", "staging");
    expect(status.aheadBy).toBe(4);
    expect(status.behindBy).toBe(2);
    expect(status.staging).toEqual({ oid: "STAGING_OID", version: "1.3.0" });
    expect(status.main).toEqual({ oid: "MAIN_OID", version: "1.2.0" });
    expect(status.unreleased).toEqual(["Add the export button", "Fix the login redirect"]);
    expect(pulls.findOpen).toHaveBeenCalledWith("Potomac-Solutions", "potomac-hq", "main", "staging");
    expect(status.openReleasePr).toBe(openPr);
    expect(status.deployments).toEqual([{ environment: "production", state: "SUCCESS", createdAt: "2026-11-01T00:00:00Z", url: null }]);
    expect(status.config).toBe(config);
  });

  it("reads the files at commits, not at branch names", async () => {
    const repos = fakeRepos();
    await releaseStatus({ repos, pulls: fakePulls() } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "o", "r");
    const refs = repos.readFile.mock.calls.map((c) => c[2]);
    expect(refs.every((ref) => ref === "STAGING_OID" || ref === "MAIN_OID")).toBe(true);
  });

  it("shows nothing for a branch that does not exist, and no open PR when none is found", async () => {
    const repos = fakeRepos({
      refOid: vi.fn(async () => null),
    });
    const status = await releaseStatus({ repos, pulls: fakePulls() } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "o", "r");
    expect(status.staging).toEqual({ oid: null, version: null });
    expect(status.main).toEqual({ oid: null, version: null });
    expect(status.unreleased).toEqual([]);
    expect(status.openReleasePr).toBeNull();
  });

  it("treats an unreadable package.json as no version rather than failing the status", async () => {
    const repos = fakeRepos({
      readFile: vi.fn(async (_o: string, _n: string, _ref: string, path: string) => (path === "package.json" ? "{bad" : CHANGELOG)),
    });
    const status = await releaseStatus({ repos, pulls: fakePulls() } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "o", "r");
    expect(status.staging.version).toBeNull();
    expect(status.unreleased).toEqual(["Add the export button", "Fix the login redirect"]);
  });
});

describe("openReleasePr", () => {
  it("opens staging into main with the staging version as the title and the unreleased entries as the body", async () => {
    const repos = fakeRepos();
    const pulls = fakePulls({ create: { number: 30 } as PullSummary });
    const pr = await openReleasePr({ repos, pulls } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "Potomac-Solutions", "potomac-hq", "1.3.0");

    expect(pulls.create).toHaveBeenCalledWith("R1", {
      title: "Release 1.3.0",
      body: "- Add the export button\n- Fix the login redirect",
      baseRef: "main",
      headRef: "staging",
      draft: false,
    });
    expect(pr.number).toBe(30);
  });

  it("refuses a confirm that does not equal the staging version, before any write", async () => {
    const repos = fakeRepos();
    const pulls = fakePulls();
    const error = await openReleasePr({ repos, pulls } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "o", "r", "1.2.0").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GateFailedError);
    expect((error as GateFailedError).gate).toBe("confirm");
    expect(pulls.create).not.toHaveBeenCalled();
  });

  it("refuses when a release PR is already open, and names it", async () => {
    const repos = fakeRepos();
    const pulls = fakePulls({ findOpen: { number: 25 } as PullSummary });
    const error = await openReleasePr({ repos, pulls } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "o", "r", "1.3.0").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GateFailedError);
    expect((error as GateFailedError).gate).toBe("open");
    expect((error as Error).message).toContain("#25");
    expect(pulls.create).not.toHaveBeenCalled();
  });

  it("refuses when the staging version cannot be read", async () => {
    const repos = fakeRepos({ refOid: vi.fn(async () => "STAGING_OID"), readFile: vi.fn(async () => null) });
    const pulls = fakePulls();
    await expect(openReleasePr({ repos, pulls } as unknown as { repos: RepoGateway; pulls: PullGateway }, config, "o", "r", "1.3.0")).rejects.toBeInstanceOf(
      GateFailedError,
    );
    expect(pulls.create).not.toHaveBeenCalled();
  });
});
