// Staging against main, and the open release PR (DESIGN.md 3.1, 4.1 and 5.6). Reads and one PR write.
import type { RepoGateConfig } from "./gates";
import { unreleasedEntries, versionOf } from "./changelog";
import type { PullGateway, PullSummary } from "./pulls";
import type { DeploymentInfo, RepoGateway } from "./repos";
import { GateFailedError, NotFoundError } from "./types";

export interface ReleaseStatus {
  config: RepoGateConfig;
  staging: { oid: string | null; version: string | null };
  main: { oid: string | null; version: string | null };
  /** Commits on staging that main does not have. */
  aheadBy: number;
  /** Commits on main that staging does not have. Release merge commits count here, so the tab says so (DESIGN.md 3.6). */
  behindBy: number;
  unreleased: string[];
  openReleasePr: PullSummary | null;
  deployments: DeploymentInfo[];
}

interface ReleaseDeps {
  repos: RepoGateway;
  pulls: PullGateway;
}

/** The version in package.json at a commit. A missing file or invalid JSON gives null, so the status still shows. */
async function versionAt(repos: RepoGateway, owner: string, name: string, oid: string | null, versionFile: string | null): Promise<string | null> {
  if (!oid || !versionFile) return null;
  const text = await repos.readFile(owner, name, oid, versionFile);
  if (text === null) return null;
  try {
    return versionOf(text);
  } catch {
    return null;
  }
}

export async function releaseStatus(deps: ReleaseDeps, config: RepoGateConfig, owner: string, name: string): Promise<ReleaseStatus> {
  const { repos, pulls } = deps;
  const [stagingOid, mainOid] = await Promise.all([
    repos.refOid(owner, name, `refs/heads/${config.stagingBranch}`),
    repos.refOid(owner, name, `refs/heads/${config.mainBranch}`),
  ]);
  const [stagingVersion, mainVersion, changelog, comparison, openReleasePr, deployments] = await Promise.all([
    versionAt(repos, owner, name, stagingOid, config.versionFile),
    versionAt(repos, owner, name, mainOid, config.versionFile),
    stagingOid && config.changelogFile ? repos.readFile(owner, name, stagingOid, config.changelogFile) : Promise.resolve(null),
    repos.compare(owner, name, config.mainBranch, config.stagingBranch),
    pulls.findOpen(owner, name, config.mainBranch, config.stagingBranch),
    repos.deployments(owner, name),
  ]);

  return {
    config,
    staging: { oid: stagingOid, version: stagingVersion },
    main: { oid: mainOid, version: mainVersion },
    aheadBy: comparison.aheadBy,
    behindBy: comparison.behindBy,
    unreleased: changelog === null ? [] : unreleasedEntries(changelog),
    openReleasePr,
    deployments,
  };
}

/**
 * Opens staging into main. The typed confirm must equal the staging version (gate "confirm"). Merging the
 * release is a separate, human action with its own gates. Opening a second release PR while one is open is
 * refused (gate "open"). Release preparation (npm version) is not run here (DESIGN.md D35).
 */
export async function openReleasePr(
  deps: ReleaseDeps,
  config: RepoGateConfig,
  owner: string,
  name: string,
  confirm: string,
): Promise<PullSummary> {
  const { repos, pulls } = deps;
  const stagingOid = await repos.refOid(owner, name, `refs/heads/${config.stagingBranch}`);
  if (!stagingOid) throw new NotFoundError(`branch ${config.stagingBranch}`);
  const version = await versionAt(repos, owner, name, stagingOid, config.versionFile);
  if (version === null) throw new GateFailedError("confirm", "The staging version could not be read");
  if (confirm !== version) throw new GateFailedError("confirm", "Type the staging version exactly to open the release pull request");

  const existing = await pulls.findOpen(owner, name, config.mainBranch, config.stagingBranch);
  if (existing) throw new GateFailedError("open", `A release pull request is already open (#${existing.number})`);

  const changelog = config.changelogFile ? await repos.readFile(owner, name, stagingOid, config.changelogFile) : null;
  const entries = changelog === null ? [] : unreleasedEntries(changelog);
  const repo = await repos.getRepo(owner, name);
  return pulls.create(repo.id, {
    title: `Release ${version}`,
    body: entries.length > 0 ? entries.map((entry) => `- ${entry}`).join("\n") : "No unreleased changelog entries.",
    baseRef: config.mainBranch,
    headRef: config.stagingBranch,
    draft: false,
  });
}
