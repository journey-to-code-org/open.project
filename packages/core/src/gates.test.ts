import { describe, expect, it } from "vitest";
import { evaluateGates, parseRepoGates, type GateId, type GateInput, type RepoGateConfig } from "./gates";
import type { CheckItem } from "./types";

// A potomac-hq style fixture (DESIGN.md 5.4). The check names are the ci.yml job names.
const REQUIRED = [
  "Domain tests, nothing installed",
  "Types, boundaries, unit and integration tests",
  "End-to-end tests",
  "Changelog gate",
  "Container builds and starts",
];

const config: RepoGateConfig = {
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

const passingChecks = (): CheckItem[] =>
  REQUIRED.map((name) => ({ name, kind: "CHECK_RUN", state: "SUCCESS", url: null, appId: 15368 }));

/** A feature PR into staging that passes every gate. */
function featureInput(over: Partial<GateInput> = {}): GateInput {
  return {
    config,
    baseRef: "staging",
    headRef: "feat/x",
    isDraft: false,
    state: "OPEN",
    mergeable: "MERGEABLE",
    authorLogin: "mikey",
    isCrossRepository: false,
    headRepository: "Potomac-Solutions/potomac-hq",
    mergeStateStatus: "CLEAN",
    allowedMethods: ["MERGE", "SQUASH"],
    method: "SQUASH",
    viewerDidAuthor: false,
    viewerLogin: "mikey",
    changedFiles: ["src/a.ts", "CHANGELOG.md"],
    checks: { headOid: "HEAD1", checks: passingChecks() },
    headVersion: null,
    mainUnreleasedHasEntries: null,
    headVersionHasEntries: null,
    confirm: null,
    ...over,
  };
}

/** A release PR from staging into main that passes every gate. */
function releaseInput(over: Partial<GateInput> = {}): GateInput {
  return featureInput({
    baseRef: "main",
    headRef: "staging",
    changedFiles: ["CHANGELOG.md", "package.json"],
    headVersion: "1.2.0",
    headVersionHasEntries: true,
    mainUnreleasedHasEntries: false,
    confirm: "1.2.0",
    ...over,
  });
}

const gate = (result: ReturnType<typeof evaluateGates>, id: GateId) => {
  const found = result.gates.find((g) => g.id === id);
  if (!found) throw new Error(`no gate ${id}`);
  return found;
};

describe("evaluateGates: the passing cases", () => {
  it("passes every gate for a feature PR into staging", () => {
    const result = evaluateGates(featureInput());
    expect(result.ok).toBe(true);
    expect(result.gates.every((g) => g.passed)).toBe(true);
  });

  it("passes every gate for a release PR from staging into main", () => {
    const result = evaluateGates(releaseInput());
    expect(result.ok).toBe(true);
  });

  it("lists every gate id once for a release base", () => {
    const ids = evaluateGates(releaseInput()).gates.map((g) => g.id).sort();
    expect(ids).toEqual(
      [
        "base-allowed",
        "release-head",
        "open",
        "not-draft",
        "mergeable",
        "checks",
        "changelog",
        "release-version",
        "confirm",
        "merge-state",
        "merge-method",
        "main-merger",
        "cross-repo",
        "config",
      ].sort(),
    );
  });
});

describe("evaluateGates: each gate fails on its own condition", () => {
  it("base-allowed: a base that is neither staging nor main", () => {
    const r = evaluateGates(featureInput({ baseRef: "feature/thing" }));
    expect(gate(r, "base-allowed").passed).toBe(false);
    expect(r.ok).toBe(false);
  });

  it("release-head: only staging from the same repository may merge into main", () => {
    expect(gate(evaluateGates(releaseInput({ headRef: "feat/x" })), "release-head").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ headRepository: "someone/potomac-hq" })), "release-head").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ headRepository: null })), "release-head").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput()), "release-head").passed).toBe(true);
  });

  it("release-head does not apply to a feature base", () => {
    const g = gate(evaluateGates(featureInput()), "release-head");
    expect(g.passed).toBe(true);
    expect(g.message).toContain("Not required");
  });

  it("cross-repo: a fork cannot merge into main", () => {
    const r = evaluateGates(releaseInput({ isCrossRepository: true }));
    expect(gate(r, "cross-repo").passed).toBe(false);
    expect(gate(r, "release-head").passed).toBe(false);
  });

  it("open: a closed or merged pull request does not pass", () => {
    expect(gate(evaluateGates(featureInput({ state: "CLOSED" })), "open").passed).toBe(false);
    expect(gate(evaluateGates(featureInput({ state: "MERGED" })), "open").passed).toBe(false);
  });

  it("not-draft: a draft does not pass", () => {
    expect(gate(evaluateGates(featureInput({ isDraft: true })), "not-draft").passed).toBe(false);
  });

  it("mergeable: a conflicting pull request does not pass; unknown still passes this gate", () => {
    expect(gate(evaluateGates(featureInput({ mergeable: "CONFLICTING" })), "mergeable").passed).toBe(false);
    expect(gate(evaluateGates(featureInput({ mergeable: "UNKNOWN" })), "mergeable").passed).toBe(true);
  });

  it("merge-state: only CLEAN, HAS_HOOKS and UNSTABLE pass", () => {
    for (const state of ["CLEAN", "HAS_HOOKS", "UNSTABLE"]) {
      expect(gate(evaluateGates(featureInput({ mergeStateStatus: state })), "merge-state").passed).toBe(true);
    }
    for (const state of ["BLOCKED", "BEHIND", "DIRTY", "DRAFT", "UNKNOWN"]) {
      expect(gate(evaluateGates(featureInput({ mergeStateStatus: state })), "merge-state").passed).toBe(false);
    }
  });

  it("merge-method: a method is required, and it must be allowed by the repository", () => {
    expect(gate(evaluateGates(featureInput({ method: null })), "merge-method").passed).toBe(false);
    expect(gate(evaluateGates(featureInput({ method: "REBASE" })), "merge-method").passed).toBe(false);
    expect(gate(evaluateGates(featureInput({ method: "MERGE" })), "merge-method").passed).toBe(true);
  });

  it("main-merger: only configured logins may merge into main, compared without case", () => {
    expect(gate(evaluateGates(releaseInput({ viewerLogin: "someone" })), "main-merger").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ viewerLogin: null })), "main-merger").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ viewerLogin: "MIKEY" })), "main-merger").passed).toBe(true);
    expect(gate(evaluateGates(featureInput({ viewerLogin: "someone" })), "main-merger").passed).toBe(true);
  });

  it("checks: every required name needs a passing CHECK_RUN from the configured app", () => {
    const missing = passingChecks().filter((c) => c.name !== "End-to-end tests");
    const r = evaluateGates(featureInput({ checks: { headOid: "HEAD1", checks: missing } }));
    expect(gate(r, "checks").passed).toBe(false);
    expect(gate(r, "checks").message).toContain("End-to-end tests");

    const failing = passingChecks().map((c) => (c.name === "Changelog gate" ? { ...c, state: "FAILURE" as const } : c));
    expect(gate(evaluateGates(featureInput({ checks: { headOid: "HEAD1", checks: failing } })), "checks").passed).toBe(false);

    const running = passingChecks().map((c) => (c.name === "Changelog gate" ? { ...c, state: "PENDING" as const } : c));
    expect(gate(evaluateGates(featureInput({ checks: { headOid: "HEAD1", checks: running } })), "checks").passed).toBe(false);
  });

  it("checks: a commit status never satisfies a required name", () => {
    const statusOnly = passingChecks().map((c) => ({ ...c, kind: "STATUS" as const, appId: null }));
    expect(gate(evaluateGates(featureInput({ checks: { headOid: "HEAD1", checks: statusOnly } })), "checks").passed).toBe(false);
  });

  it("checks: a run from another app does not satisfy the name", () => {
    const otherApp = passingChecks().map((c) => ({ ...c, appId: 999 }));
    expect(gate(evaluateGates(featureInput({ checks: { headOid: "HEAD1", checks: otherApp } })), "checks").passed).toBe(false);
  });

  it("changelog: a feature PR into staging must change the changelog", () => {
    expect(gate(evaluateGates(featureInput({ changedFiles: ["src/a.ts"] })), "changelog").passed).toBe(false);
    expect(gate(evaluateGates(featureInput({ changedFiles: ["CHANGELOG.md"] })), "changelog").passed).toBe(true);
  });

  it("changelog: Dependabot is exempt when configured, and not otherwise", () => {
    const dependabot = featureInput({ authorLogin: "dependabot[bot]", changedFiles: ["package.json"] });
    expect(gate(evaluateGates(dependabot), "changelog").passed).toBe(true);
    const strict = { ...config, dependabotExempt: false };
    expect(gate(evaluateGates({ ...dependabot, config: strict }), "changelog").passed).toBe(false);
  });

  it("changelog: not required when the repository has no changelog file", () => {
    const noFile = { ...config, changelogFile: null };
    expect(gate(evaluateGates(featureInput({ config: noFile, changedFiles: [] })), "changelog").passed).toBe(true);
  });

  it("release-version: the version needs entries, and Unreleased must be empty", () => {
    expect(gate(evaluateGates(releaseInput({ headVersionHasEntries: false })), "release-version").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ mainUnreleasedHasEntries: true })), "release-version").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ mainUnreleasedHasEntries: null })), "release-version").passed).toBe(false);
  });

  it("confirm: the typed version must equal the head version exactly", () => {
    expect(gate(evaluateGates(releaseInput({ confirm: "1.1.0" })), "confirm").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ confirm: null })), "confirm").passed).toBe(false);
    expect(gate(evaluateGates(releaseInput({ headVersion: null, confirm: "1.2.0" })), "confirm").passed).toBe(false);
  });

  it("config: a missing configuration refuses every merge with one failing gate", () => {
    const r = evaluateGates({ ...featureInput(), config: null as unknown as RepoGateConfig });
    expect(r.ok).toBe(false);
    expect(r.gates).toEqual([{ id: "config", passed: false, message: expect.any(String) }]);
  });
});

describe("parseRepoGates", () => {
  const entry = {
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
  const json = (value: unknown) => JSON.stringify(value);

  it("returns no entries for an unset or blank value", () => {
    expect(parseRepoGates(undefined)).toEqual([]);
    expect(parseRepoGates("")).toEqual([]);
    expect(parseRepoGates("   ")).toEqual([]);
  });

  it("parses the potomac-hq entry exactly", () => {
    expect(parseRepoGates(json([entry]))).toEqual([config]);
  });

  it("accepts a null changelog and version file", () => {
    const [parsed] = parseRepoGates(json([{ ...entry, changelogFile: null, versionFile: null }]));
    expect(parsed).toMatchObject({ changelogFile: null, versionFile: null });
  });

  it("refuses invalid JSON without echoing the value", () => {
    expect(() => parseRepoGates('{"secret": ')).toThrow("REPO_GATES is not valid JSON");
    expect(() => parseRepoGates('{"secret": ')).not.toThrow(/secret/);
  });

  it("refuses a value that is not an array", () => {
    expect(() => parseRepoGates(json({ repository: "a/b" }))).toThrow("must be a JSON array");
  });

  it("refuses a missing key and an unknown key", () => {
    const { denyAutomation: _omit, ...missing } = entry;
    expect(() => parseRepoGates(json([missing]))).toThrow("missing denyAutomation");
    expect(() => parseRepoGates(json([{ ...entry, typo: true }]))).toThrow("unknown key: typo");
  });

  it("refuses bad repository names, equal branches, and empty required checks", () => {
    expect(() => parseRepoGates(json([{ ...entry, repository: "potomac-hq" }]))).toThrow("must be owner/name");
    expect(() => parseRepoGates(json([{ ...entry, stagingBranch: "main" }]))).toThrow("different staging and main");
    expect(() => parseRepoGates(json([{ ...entry, requiredChecks: [] }]))).toThrow("requiredChecks must not be empty");
  });

  it("refuses a checkAppId that is not a positive integer, and a bad denyWrites value", () => {
    expect(() => parseRepoGates(json([{ ...entry, checkAppId: 0 }]))).toThrow("positive integer");
    expect(() => parseRepoGates(json([{ ...entry, checkAppId: "15368" }]))).toThrow("positive integer");
    expect(() => parseRepoGates(json([{ ...entry, denyWrites: ["labels", "issues"] }]))).toThrow("denyWrites");
  });

  it("refuses the same repository twice, in any letter case", () => {
    expect(() => parseRepoGates(json([entry, { ...entry, repository: "potomac-solutions/POTOMAC-HQ" }]))).toThrow("repeats");
  });

  it("refuses a boolean that is not a boolean", () => {
    expect(() => parseRepoGates(json([{ ...entry, denyAutomation: "yes" }]))).toThrow("true or false");
  });
});
