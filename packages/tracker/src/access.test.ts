import { GitHubRequestError, NotFoundError, type RepoGateConfig } from "@open-project/core";
import { describe, expect, it } from "vitest";
import { gateFor, isNoAccess, isReauthError } from "./access";

describe("isNoAccess (R3-access)", () => {
  it("is true for a 404 and for a NotFoundError", () => {
    expect(isNoAccess(new GitHubRequestError(404, "no"))).toBe(true);
    expect(isNoAccess(new NotFoundError("PVTI_1"))).toBe(true);
  });

  it("is true for a 403 with no retry-after", () => {
    expect(isNoAccess(new GitHubRequestError(403, "no"))).toBe(true);
  });

  it("is false for a 403 with a retry-after, which is a secondary rate limit and transient", () => {
    expect(isNoAccess(new GitHubRequestError(403, "slow down", 60))).toBe(false);
  });

  it("is false for other statuses and for other errors, so they propagate", () => {
    expect(isNoAccess(new GitHubRequestError(500, "down"))).toBe(false);
    expect(isNoAccess(new GitHubRequestError(429, "limit", 60))).toBe(false);
    expect(isNoAccess(new Error("boom"))).toBe(false);
    expect(isNoAccess(null)).toBe(false);
  });
});

describe("isReauthError (R5-reauth)", () => {
  it("is true for a ReauthRequired error and for a GitHub 401", () => {
    expect(isReauthError(Object.assign(new Error("expired"), { name: "ReauthRequired" }))).toBe(true);
    expect(isReauthError(new GitHubRequestError(401, "bad credentials"))).toBe(true);
  });

  it("is false for other statuses, for a network error with no status, and for non-errors", () => {
    expect(isReauthError(new GitHubRequestError(403, "no"))).toBe(false);
    expect(isReauthError(new GitHubRequestError(500, "down"))).toBe(false);
    expect(isReauthError(new TypeError("fetch failed"))).toBe(false);
    expect(isReauthError(null)).toBe(false);
    expect(isReauthError("401")).toBe(false);
  });
});

describe("gateFor (R5-gate)", () => {
  const gate = (repository: string, denyAutomation = false): RepoGateConfig => ({
    repository,
    stagingBranch: "staging",
    mainBranch: "main",
    requiredChecks: [],
    changelogFile: null,
    versionFile: null,
    dependabotExempt: false,
    checkAppId: 15368,
    mainMergers: [],
    denyWrites: [],
    denyAutomation,
  });

  it("finds the repository's gate by name, without regard to case, and none for a null repository", () => {
    const gates = [gate("acme/widgets", true), gate("acme/other")];

    expect(gateFor(gates, "ACME/Widgets")?.denyAutomation).toBe(true);
    expect(gateFor(gates, "acme/other")?.repository).toBe("acme/other");
    expect(gateFor(gates, "acme/missing")).toBeUndefined();
    expect(gateFor(gates, null)).toBeUndefined();
  });
});
