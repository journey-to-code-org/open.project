// Release gates for potomac-hq style repositories (DESIGN.md 4.1 and 5.4). Pure functions: the routes supply the facts.
import type { CheckSummary } from "./types";

/** One entry of REPO_GATES. checkAppId 15368 is the GitHub Actions app (VERIFY). */
export interface RepoGateConfig {
  repository: string;
  stagingBranch: string;
  mainBranch: string;
  requiredChecks: string[];
  changelogFile: string | null;
  versionFile: string | null;
  dependabotExempt: boolean;
  checkAppId: number;
  mainMergers: string[];
  denyWrites: ("labels" | "milestones" | "branches" | "settings")[];
  denyAutomation: boolean;
}

export type GateId =
  | "base-allowed"
  | "release-head"
  | "open"
  | "not-draft"
  | "mergeable"
  | "checks"
  | "changelog"
  | "release-version"
  | "confirm"
  | "merge-state"
  | "merge-method"
  | "main-merger"
  | "cross-repo"
  | "config";

export interface GateInput {
  config: RepoGateConfig;
  baseRef: string;
  headRef: string;
  isDraft: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergeable: string;
  authorLogin: string | null;
  isCrossRepository: boolean;
  /** Added to the Wave 0 contract: headRepository.nameWithOwner, or null when GitHub no longer has the fork (schema:27625). */
  headRepository: string | null;
  mergeStateStatus: string;
  allowedMethods: ("MERGE" | "SQUASH" | "REBASE")[];
  /** Added to the Wave 0 contract: the method being checked. Null means none is chosen yet, which fails merge-method. */
  method: "MERGE" | "SQUASH" | "REBASE" | null;
  viewerDidAuthor: boolean;
  viewerLogin: string | null;
  changedFiles: string[];
  checks: CheckSummary;
  headVersion: string | null;
  mainUnreleasedHasEntries: boolean | null;
  headVersionHasEntries: boolean | null;
  confirm: string | null;
}

export interface GateResult {
  ok: boolean;
  gates: { id: GateId; passed: boolean; message: string }[];
}

const CONFIG_KEYS = [
  "repository",
  "stagingBranch",
  "mainBranch",
  "requiredChecks",
  "changelogFile",
  "versionFile",
  "dependabotExempt",
  "checkAppId",
  "mainMergers",
  "denyWrites",
  "denyAutomation",
] as const;
const DENY_WRITES = ["labels", "milestones", "branches", "settings"] as const;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEPENDABOT = "dependabot[bot]";

/** Parses REPO_GATES. An unset or blank value is no entries. Throws on malformed input (the message never echoes it). */
export function parseRepoGates(json: string | undefined): RepoGateConfig[] {
  if (json === undefined || json.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("REPO_GATES is not valid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("REPO_GATES must be a JSON array");

  const seen = new Set<string>();
  return parsed.map((entry, index) => {
    const where = `REPO_GATES[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error(`${where} must be an object`);
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!(CONFIG_KEYS as readonly string[]).includes(key)) throw new Error(`${where} has an unknown key: ${key}`);
    }
    for (const key of CONFIG_KEYS) {
      if (!(key in record)) throw new Error(`${where} is missing ${key}`);
    }

    const config: RepoGateConfig = {
      repository: requireString(record, "repository", where),
      stagingBranch: requireString(record, "stagingBranch", where),
      mainBranch: requireString(record, "mainBranch", where),
      requiredChecks: requireStrings(record, "requiredChecks", where),
      changelogFile: nullableString(record, "changelogFile", where),
      versionFile: nullableString(record, "versionFile", where),
      dependabotExempt: requireBoolean(record, "dependabotExempt", where),
      checkAppId: requirePositiveInteger(record, "checkAppId", where),
      mainMergers: requireStrings(record, "mainMergers", where, true),
      denyWrites: requireDenyWrites(record, where),
      denyAutomation: requireBoolean(record, "denyAutomation", where),
    };
    if (!REPOSITORY_PATTERN.test(config.repository)) throw new Error(`${where}.repository must be owner/name`);
    if (config.stagingBranch === config.mainBranch) throw new Error(`${where} needs different staging and main branches`);
    const key = config.repository.toLowerCase();
    if (seen.has(key)) throw new Error(`${where} repeats ${config.repository}`);
    seen.add(key);
    return config;
  });
}

function requireString(record: Record<string, unknown>, key: string, where: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "" || value.length > 200) throw new Error(`${where}.${key} must be a non-empty string`);
  return value;
}

function nullableString(record: Record<string, unknown>, key: string, where: string): string | null {
  const value = record[key];
  if (value === null) return null;
  return requireString(record, key, where);
}

function requireStrings(record: Record<string, unknown>, key: string, where: string, allowEmpty = false): string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new Error(`${where}.${key} must be a list of non-empty strings`);
  }
  if (!allowEmpty && value.length === 0) throw new Error(`${where}.${key} must not be empty`);
  return value as string[];
}

function requireBoolean(record: Record<string, unknown>, key: string, where: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") throw new Error(`${where}.${key} must be true or false`);
  return value;
}

function requirePositiveInteger(record: Record<string, unknown>, key: string, where: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new Error(`${where}.${key} must be a positive integer`);
  return value;
}

function requireDenyWrites(record: Record<string, unknown>, where: string): RepoGateConfig["denyWrites"] {
  const value = record.denyWrites;
  if (!Array.isArray(value) || value.some((item) => !(DENY_WRITES as readonly unknown[]).includes(item))) {
    throw new Error(`${where}.denyWrites must list only labels, milestones, branches or settings`);
  }
  return value as RepoGateConfig["denyWrites"];
}

const sameLogin = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

/**
 * Evaluates every gate in order and reports each one, so the dialog can show them all. `ok` is true only when
 * every gate passes. Gates that do not apply to the base pass with a note.
 */
export function evaluateGates(input: GateInput): GateResult {
  const config = input.config;
  if (!config) {
    return { ok: false, gates: [{ id: "config", passed: false, message: "No release gate configuration exists for this repository" }] };
  }
  const gates: GateResult["gates"] = [];
  const add = (id: GateId, passed: boolean, message: string) => gates.push({ id, passed, message });
  const onMain = input.baseRef === config.mainBranch;
  const onStaging = input.baseRef === config.stagingBranch;
  const notApplicable = (base: string) => `Not required for a base of ${base}`;

  add("config", true, "Gate configuration found");

  add(
    "base-allowed",
    onMain || onStaging,
    onMain || onStaging ? `Base ${input.baseRef} is a release branch` : `Base ${input.baseRef} is not the staging or main branch`,
  );

  if (onMain) {
    const sourceOk =
      input.headRef === config.stagingBranch &&
      !input.isCrossRepository &&
      input.headRepository !== null &&
      input.headRepository.toLowerCase() === config.repository.toLowerCase();
    add(
      "release-head",
      sourceOk,
      sourceOk
        ? `Head is ${config.stagingBranch} in ${config.repository}`
        : `Only ${config.stagingBranch} from ${config.repository} may merge into ${config.mainBranch}`,
    );
  } else {
    add("release-head", true, notApplicable(input.baseRef));
  }

  add(
    "cross-repo",
    !onMain || !input.isCrossRepository,
    !onMain || !input.isCrossRepository ? "No cross-repository gate applies" : `A fork cannot merge into ${config.mainBranch}`,
  );

  add("open", input.state === "OPEN", input.state === "OPEN" ? "Pull request is open" : `Pull request is ${input.state.toLowerCase()}`);
  add("not-draft", !input.isDraft, input.isDraft ? "Pull request is a draft" : "Pull request is ready for review");
  add(
    "mergeable",
    input.mergeable !== "CONFLICTING",
    input.mergeable !== "CONFLICTING" ? "No merge conflicts" : "Pull request has merge conflicts",
  );

  const stateOk = ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(input.mergeStateStatus);
  add(
    "merge-state",
    stateOk,
    stateOk ? `Merge state is ${input.mergeStateStatus}` : `Merge state is ${input.mergeStateStatus}; GitHub will not merge it yet`,
  );

  if (input.method === null) {
    add("merge-method", false, "Choose a merge method");
  } else {
    const allowed = input.allowedMethods.includes(input.method);
    add("merge-method", allowed, allowed ? `${input.method} is allowed` : `${input.method} is not allowed by this repository`);
  }

  if (onMain) {
    const merger = input.viewerLogin !== null && config.mainMergers.some((login) => sameLogin(input.viewerLogin, login));
    add("main-merger", merger, merger ? "You may merge into main" : `Only the configured main mergers may merge into ${config.mainBranch}`);
  } else {
    add("main-merger", true, notApplicable(input.baseRef));
  }

  const failedChecks: string[] = [];
  for (const name of config.requiredChecks) {
    const runs = input.checks.checks.filter((c) => c.kind === "CHECK_RUN" && c.name === name && c.appId === config.checkAppId);
    // At least one run, and every run from this app passed. A failing or still-running run with the same name
    // blocks the merge, which is stricter than the design's "no FAILURE" rule (fail closed on PENDING).
    const passed = runs.length > 0 && runs.every((r) => r.state === "SUCCESS");
    if (!passed) failedChecks.push(name);
  }
  add(
    "checks",
    failedChecks.length === 0,
    failedChecks.length === 0
      ? "All required checks passed"
      : `Required checks not passing: ${failedChecks.join(", ")}`,
  );

  const dependabot = config.dependabotExempt && sameLogin(input.authorLogin, DEPENDABOT);
  if (onStaging && config.changelogFile !== null && !dependabot) {
    const included = input.changedFiles.includes(config.changelogFile);
    add(
      "changelog",
      included,
      included ? `${config.changelogFile} is changed` : `Add a line to ${config.changelogFile}`,
    );
  } else {
    add("changelog", true, dependabot ? "Dependabot pull requests are exempt" : "No changelog line is required for this base");
  }

  // potomac-hq's check.mjs main (lines 22-29) reads one CHANGELOG.md and one package.json: the copies in the pull
  // request's CI checkout (actions/checkout on pull_request checks out the merge of head into base, which for a
  // staging-to-main release carries staging's files), never main's own. Both headVersionHasEntries and
  // mainUnreleasedHasEntries therefore come from the head commit's CHANGELOG.md (the server reads it at headOid,
  // with package.json from the same commit), the closest file open.project can read before the merge exists.
  // "main" in mainUnreleasedHasEntries names the base branch the rule applies to, not the file read. The version
  // section must have entries and Unreleased must have none, as check.mjs requires.
  if (onMain) {
    const versionOk = input.headVersionHasEntries === true && input.mainUnreleasedHasEntries === false;
    add(
      "release-version",
      versionOk,
      versionOk
        ? "The version section has entries and Unreleased is empty"
        : "The version section needs entries, and the Unreleased section must be empty",
    );
  } else {
    add("release-version", true, notApplicable(input.baseRef));
  }

  if (onMain) {
    const confirmed = input.headVersion !== null && input.confirm !== null && input.confirm === input.headVersion;
    add(
      "confirm",
      confirmed,
      confirmed ? `Confirmed version ${input.headVersion}` : "Type the version exactly to confirm the release",
    );
  } else {
    add("confirm", true, notApplicable(input.baseRef));
  }

  return { ok: gates.every((g) => g.passed), gates };
}
