import type { CheckItem, PullSummary, RepoGateConfig, ReviewThread } from "@open-project/core";
import { describe, expect, it } from "vitest";
import type { PullGateFacts } from "../../api/pulls";
import {
  anchorOf,
  canMerge,
  changelogLineError,
  changelogTitleError,
  checkCounts,
  defaultMergeMethod,
  deployStateText,
  errorText,
  filterByAuthor,
  formatQueueFilter,
  isBranchName,
  isCommentable,
  latestPerEnvironment,
  mergeGateResult,
  mergeStateText,
  NO_CONFIG_MESSAGE,
  NO_METHOD_MESSAGE,
  pageGates,
  parsePatch,
  parseQueueFilter,
  placeThreads,
  queueGates,
  QUEUE_GATE_IDS,
  releasePrBlocker,
  requiresTypedVersion,
  retitle,
  reviewBodyError,
  reviewDecisionText,
  reviewerCandidates,
  reviewEventDisabled,
  reviewStateText,
  safeHref,
  slugError,
  sortChecks,
  suggestSlug,
  updateBranchBlocker,
} from "./view-model";

const REQUIRED = ["Changelog gate", "End-to-end tests"];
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
const passing: CheckItem[] = REQUIRED.map((name) => ({ name, kind: "CHECK_RUN", state: "SUCCESS", url: null, appId: 15368 }));

function summary(over: Partial<PullSummary> = {}): PullSummary {
  return {
    id: "PR_7",
    number: 7,
    title: "feat: export",
    url: "https://github.com/Potomac-Solutions/potomac-hq/pull/7",
    state: "OPEN",
    isDraft: false,
    author: "ana",
    baseRef: "staging",
    headRef: "feat/export",
    headOid: "a".repeat(40),
    isCrossRepository: false,
    headRepository: "Potomac-Solutions/potomac-hq",
    reviewDecision: "APPROVED",
    checksState: "SUCCESS",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    updatedAt: "2026-11-28T00:00:00Z",
    labels: [],
    milestone: null,
    assignees: [],
    ...over,
  };
}

/** Facts for a feature PR into staging that passes every gate. */
function featureFacts(over: Partial<PullGateFacts> = {}): PullGateFacts {
  return {
    config,
    baseRef: "staging",
    headRef: "feat/export",
    isDraft: false,
    state: "OPEN",
    mergeable: "MERGEABLE",
    authorLogin: "ana",
    isCrossRepository: false,
    headRepository: "Potomac-Solutions/potomac-hq",
    mergeStateStatus: "CLEAN",
    allowedMethods: ["MERGE", "SQUASH"],
    viewerDidAuthor: false,
    viewerLogin: "mikey",
    changedFiles: ["src/a.ts", "CHANGELOG.md"],
    checks: { headOid: "a".repeat(40), checks: passing },
    headVersion: null,
    mainUnreleasedHasEntries: null,
    headVersionHasEntries: null,
    ...over,
  };
}

const releaseFacts = (over: Partial<PullGateFacts> = {}) =>
  featureFacts({ baseRef: "main", headRef: "staging", headVersion: "1.3.0", headVersionHasEntries: true, mainUnreleasedHasEntries: false, ...over });

describe("queue gates (the gate list the queue shows)", () => {
  it("shows only the gates a summary decides, and none of them blocks a ready feature PR", () => {
    const { gates, blocking } = queueGates(summary(), config, "mikey");
    expect(gates.map((g) => g.id)).toEqual(["config", "base-allowed", "release-head", "cross-repo", "open", "not-draft", "mergeable", "merge-state", "main-merger"]);
    expect(gates.every((g) => QUEUE_GATE_IDS.includes(g.id))).toBe(true);
    expect(blocking).toBeNull();
  });

  it("names the first blocking gate: a draft, a conflict, a feature head into main", () => {
    expect(queueGates(summary({ isDraft: true }), config, "mikey").blocking?.id).toBe("not-draft");
    expect(queueGates(summary({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), config, "mikey").blocking?.id).toBe("mergeable");
    expect(queueGates(summary({ baseRef: "main" }), config, "mikey").blocking?.id).toBe("release-head");
  });

  it("blocks a release PR for someone outside mainMergers, and not for a merger", () => {
    const release = summary({ baseRef: "main", headRef: "staging" });
    expect(queueGates(release, config, "ana").blocking?.id).toBe("main-merger");
    expect(queueGates(release, config, "MIKEY").blocking).toBeNull();
  });

  it("is default-deny without a configuration: one failing config gate", () => {
    expect(queueGates(summary(), null, "mikey")).toEqual({
      gates: [{ id: "config", passed: false, message: NO_CONFIG_MESSAGE }],
      blocking: { id: "config", passed: false, message: NO_CONFIG_MESSAGE },
    });
  });
});

describe("the merge-enabled decision", () => {
  it("enables merge only when every gate passes, visibility is known and nothing is in flight", () => {
    const result = mergeGateResult(featureFacts(), "SQUASH", "");
    expect(result.ok).toBe(true);
    expect(canMerge(result, true, false)).toBe(true);
    expect(canMerge(result, false, false)).toBe(false);
    expect(canMerge(result, true, true)).toBe(false);
  });

  it("keeps merge disabled when any single gate fails", () => {
    const failing: Partial<PullGateFacts>[] = [
      { isDraft: true },
      { mergeable: "CONFLICTING" },
      { mergeStateStatus: "BEHIND" },
      { changedFiles: ["src/a.ts"] },
      { checks: { headOid: null, checks: passing.slice(1) } },
      { baseRef: "develop" },
    ];
    for (const over of failing) {
      const result = mergeGateResult(featureFacts(over), "SQUASH", "");
      expect(result.ok).toBe(false);
      expect(canMerge(result, true, false)).toBe(false);
    }
  });

  it("needs a method the repository allows", () => {
    expect(mergeGateResult(featureFacts(), "REBASE", "").ok).toBe(false);
    expect(mergeGateResult(featureFacts(), null, "").ok).toBe(false);
  });

  it("refuses everything without a configuration, and an empty gate list never enables merge", () => {
    const result = mergeGateResult(null, "SQUASH", "1.3.0");
    expect(result).toEqual({ ok: false, gates: [{ id: "config", passed: false, message: NO_CONFIG_MESSAGE }] });
    expect(canMerge({ ok: true, gates: [] }, true, false)).toBe(false);
  });
});

describe("the typed-confirmation rule", () => {
  it("asks for the typed version only for a merge into main", () => {
    expect(requiresTypedVersion(releaseFacts())).toBe(true);
    expect(requiresTypedVersion(featureFacts())).toBe(false);
    expect(requiresTypedVersion(null)).toBe(false);
  });

  it("passes only when the typed text equals the head version exactly", () => {
    const facts = releaseFacts();
    const confirmGate = (typed: string) => mergeGateResult(facts, "MERGE", typed).gates.find((g) => g.id === "confirm");
    expect(mergeGateResult(facts, "MERGE", "1.3.0").ok).toBe(true);
    for (const typed of ["", "1.3", "1.3.0 ", "v1.3.0", "1.2.0"]) {
      expect(confirmGate(typed)?.passed).toBe(false);
      expect(mergeGateResult(facts, "MERGE", typed).ok).toBe(false);
    }
  });

  it("cannot pass when the head version is unknown", () => {
    expect(mergeGateResult(releaseFacts({ headVersion: null }), "MERGE", "1.3.0").ok).toBe(false);
  });

  it("ignores typed text for a feature base", () => {
    expect(mergeGateResult(featureFacts(), "SQUASH", "anything").ok).toBe(true);
  });

  it("the page list leaves the typed version to the dialog", () => {
    expect(pageGates(releaseFacts()).some((g) => g.id === "confirm")).toBe(false);
    expect(pageGates(releaseFacts()).every((g) => g.passed)).toBe(true);
    const noMethod = pageGates(featureFacts({ allowedMethods: [] })).find((g) => g.id === "merge-method");
    expect(noMethod).toEqual({ id: "merge-method", passed: false, message: NO_METHOD_MESSAGE });
  });
});

describe("defaultMergeMethod", () => {
  it("prefers a merge commit for a release and squash for a feature branch, within what is allowed", () => {
    expect(defaultMergeMethod(["MERGE", "SQUASH"], true)).toBe("MERGE");
    expect(defaultMergeMethod(["MERGE", "SQUASH"], false)).toBe("SQUASH");
    expect(defaultMergeMethod(["REBASE"], true)).toBe("REBASE");
    expect(defaultMergeMethod([], false)).toBeNull();
  });
});

describe("reviews", () => {
  it("disables approve on one's own pull request only", () => {
    expect(reviewEventDisabled("APPROVE", true)).toBe(true);
    expect(reviewEventDisabled("APPROVE", false)).toBe(false);
    expect(reviewEventDisabled("REQUEST_CHANGES", true)).toBe(false);
    expect(reviewEventDisabled("COMMENT", true)).toBe(false);
  });

  it("needs a body for request changes and comment, not for approve", () => {
    expect(reviewBodyError("APPROVE", "")).toBeNull();
    expect(reviewBodyError("REQUEST_CHANGES", "  ")).toMatch(/what needs to change/);
    expect(reviewBodyError("COMMENT", "")).not.toBeNull();
    expect(reviewBodyError("COMMENT", "Looks good")).toBeNull();
  });

  it("does not suggest the author or someone already asked", () => {
    const found = [
      { id: "U1", login: "Ana" },
      { id: "U2", login: "bo" },
      { id: "U3", login: "cy" },
    ];
    expect(reviewerCandidates(found, { author: "ana", reviewRequests: [{ id: "U3", login: "cy" }] })).toEqual([{ id: "U2", login: "bo" }]);
  });
});

describe("parsePatch and inline comment placement", () => {
  const patch = [
    "@@ -1,4 +1,5 @@ export function a() {",
    " line one",
    "-old two",
    "+new two",
    "+new three",
    " line four",
    "",
    "@@ -20 +21,2 @@",
    "-twenty",
    "+twenty-one",
    "+twenty-two",
    "\\ No newline at end of file",
    "",
  ].join("\n");

  it("numbers base and head lines from the hunk headers", () => {
    const lines = parsePatch(patch);
    expect(lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["hunk", null, null],
      ["context", 1, 1],
      ["del", 2, null],
      ["add", null, 2],
      ["add", null, 3],
      ["context", 3, 4],
      ["context", 4, 5],
      ["hunk", null, null],
      ["del", 20, null],
      ["add", null, 21],
      ["add", null, 22],
      ["meta", null, null],
    ]);
    expect(lines[2]?.text).toBe("old two");
    expect(lines[11]?.text).toBe("No newline at end of file");
  });

  it("anchors added and context lines on the head side, deletions on the base side", () => {
    const lines = parsePatch(patch);
    expect(anchorOf(lines[1]!)).toEqual({ side: "RIGHT", line: 1 });
    expect(anchorOf(lines[2]!)).toEqual({ side: "LEFT", line: 2 });
    expect(anchorOf(lines[3]!)).toEqual({ side: "RIGHT", line: 2 });
    expect(anchorOf(lines[0]!)).toBeNull();
    expect(isCommentable(lines, "RIGHT", 22)).toBe(true);
    expect(isCommentable(lines, "LEFT", 20)).toBe(true);
    expect(isCommentable(lines, "LEFT", 21)).toBe(false);
    expect(isCommentable(lines, "RIGHT", 10)).toBe(false);
  });

  it("parses a new file and ignores the empty string after the last newline", () => {
    const lines = parsePatch("@@ -0,0 +1,2 @@\n+a\n+b\n");
    expect(lines.map((l) => [l.kind, l.newLine])).toEqual([
      ["hunk", null],
      ["add", 1],
      ["add", 2],
    ]);
  });

  it("places threads under their line, and keeps outdated and unmatched threads aside", () => {
    const lines = parsePatch(patch);
    const thread = (id: string, side: "LEFT" | "RIGHT", line: number | null, outdated = false): ReviewThread => ({
      id,
      path: "src/a.ts",
      line,
      side,
      resolved: false,
      outdated,
      comments: [],
    });
    const { byLine, unplaced } = placeThreads(lines, [
      thread("T1", "RIGHT", 2),
      thread("T2", "LEFT", 2),
      thread("T3", "RIGHT", 2),
      thread("T4", "RIGHT", 99),
      thread("T5", "RIGHT", 1, true),
      thread("T6", "RIGHT", null),
    ]);
    expect(byLine.get(3)?.map((t) => t.id)).toEqual(["T1", "T3"]);
    expect(byLine.get(2)?.map((t) => t.id)).toEqual(["T2"]);
    expect(unplaced.map((t) => t.id)).toEqual(["T4", "T5", "T6"]);
  });
});

describe("queue filter", () => {
  it("reads state, base and author from the hash query and drops bad values", () => {
    expect(parseQueueFilter("#/repos/o/r/pulls?state=merged&base=staging&author=ana")).toEqual({ state: "merged", base: "staging", author: "ana" });
    expect(parseQueueFilter("#/repos/o/r/pulls?state=nope&base=a..b")).toEqual({ state: "open", base: "", author: "" });
    expect(parseQueueFilter("#/repos/o/r/pulls")).toEqual({ state: "open", base: "", author: "" });
  });

  it("round-trips through formatQueueFilter and leaves defaults out", () => {
    const filter = { state: "all" as const, base: "main", author: "bo" };
    expect(parseQueueFilter(`#/x${formatQueueFilter(filter)}`)).toEqual(filter);
    expect(formatQueueFilter({ state: "open", base: "", author: "" })).toBe("");
  });

  it("checks branch names as the server does", () => {
    expect(isBranchName("feat/x-1.2")).toBe(true);
    expect(isBranchName("a..b")).toBe(false);
    expect(isBranchName("has space")).toBe(false);
  });

  it("filters loaded pull requests by author without case and with an optional @", () => {
    const items = [summary({ author: "Ana" }), summary({ author: "bo" }), summary({ author: null })];
    expect(filterByAuthor(items, "@ana").map((p) => p.author)).toEqual(["Ana"]);
    expect(filterByAuthor(items, "")).toHaveLength(3);
  });
});

describe("changelog pull request fields", () => {
  it("accepts a lower-case slug and suggests one from text", () => {
    expect(slugError("share-link")).toBeNull();
    expect(slugError("")).not.toBeNull();
    expect(slugError("Share")).not.toBeNull();
    expect(slugError("-share")).not.toBeNull();
    expect(slugError("x".repeat(61))).not.toBeNull();
    expect(suggestSlug("Add the Share link!")).toBe("add-the-share-link");
  });

  it("refuses an empty line, a line break, a heading and a version", () => {
    expect(changelogLineError("Add the share link")).toBeNull();
    expect(changelogLineError("  ")).not.toBeNull();
    expect(changelogLineError("two\nlines")).not.toBeNull();
    expect(changelogLineError("## Heading")).not.toBeNull();
    expect(changelogLineError("[1.4.0] - today")).not.toBeNull();
    expect(changelogLineError("x".repeat(301))).not.toBeNull();
  });

  it("needs a type prefix on the title, one line, and no app name", () => {
    expect(changelogTitleError("feat: add the share link")).toBeNull();
    expect(changelogTitleError("fix(board): keep focus")).toBeNull();
    expect(changelogTitleError("Add the share link")).not.toBeNull();
    expect(changelogTitleError("feat: add it\nCo-authored-by: x")).not.toBeNull();
    expect(changelogTitleError("feat: add it with open.project")).not.toBeNull();
  });
});

describe("checks, deployments and the release pull request", () => {
  const check = (name: string, state: CheckItem["state"]): CheckItem => ({ name, kind: "CHECK_RUN", state, url: null, appId: 1 });

  it("counts and sorts checks with failures first", () => {
    const checks = [check("b", "SUCCESS"), check("a", "PENDING"), check("c", "FAILURE"), check("a", "SUCCESS")];
    expect(checkCounts(checks)).toEqual({ SUCCESS: 2, FAILURE: 1, PENDING: 1 });
    expect(sortChecks(checks).map((c) => `${c.state}:${c.name}`)).toEqual(["FAILURE:c", "PENDING:a", "SUCCESS:a", "SUCCESS:b"]);
  });

  it("keeps the newest deployment per environment", () => {
    const deployments = [
      { environment: "test", state: "SUCCESS", createdAt: "2026-11-01T00:00:00Z", url: null },
      { environment: "production", state: "FAILURE", createdAt: "2026-11-03T00:00:00Z", url: null },
      { environment: "test", state: "IN_PROGRESS", createdAt: "2026-11-04T00:00:00Z", url: null },
    ];
    expect(latestPerEnvironment(deployments).map((d) => `${d.environment}:${d.state}`)).toEqual(["test:IN_PROGRESS", "production:FAILURE"]);
    expect(deployStateText("SUCCESS")).toBe("Deployed");
    expect(deployStateText("NO_STATUS")).toBe("No status yet");
  });

  it("says why the release pull request cannot be opened", () => {
    const ready = { aheadBy: 3, staging: { version: "1.3.0" }, openReleasePr: null };
    expect(releasePrBlocker(ready)).toBeNull();
    expect(releasePrBlocker({ ...ready, openReleasePr: { number: 25 } })).toContain("#25");
    expect(releasePrBlocker({ ...ready, staging: { version: null } })).not.toBeNull();
    expect(releasePrBlocker({ ...ready, aheadBy: 0 })).not.toBeNull();
  });
});

describe("links, update-branch and titles", () => {
  it("keeps only http and https link targets", () => {
    expect(safeHref("https://github.com/o/r/runs/1")).toBe("https://github.com/o/r/runs/1");
    expect(safeHref("http://ci.example/x")).toBe("http://ci.example/x");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,<script>")).toBeNull();
    expect(safeHref("not a url")).toBeNull();
    expect(safeHref(null)).toBeNull();
  });

  it("mirrors the server's update-branch refusals", () => {
    const open = { state: "OPEN", baseRef: "staging", headRef: "feat/x", headOid: "a".repeat(40) };
    const allowed = { ...config, denyWrites: [] as RepoGateConfig["denyWrites"] };
    expect(updateBranchBlocker(open, allowed)).toBeNull();
    expect(updateBranchBlocker(open, null)).toBeNull();
    expect(updateBranchBlocker({ ...open, baseRef: "main", headRef: "staging" }, allowed)).toContain("not updated from main");
    expect(updateBranchBlocker(open, config)).toContain("turned off");
    expect(updateBranchBlocker({ ...open, state: "CLOSED" }, allowed)).not.toBeNull();
    expect(updateBranchBlocker({ ...open, headOid: null }, allowed)).not.toBeNull();
  });

  it("moves the title's type with the branch type, and leaves a custom title alone", () => {
    expect(retitle("feat: add it", "feat", "fix")).toBe("fix: add it");
    expect(retitle("feat(board): add it", "feat", "docs")).toBe("docs(board): add it");
    expect(retitle("feature flags", "feat", "fix")).toBe("feature flags");
    expect(retitle("chore: x", "feat", "fix")).toBe("chore: x");
  });

  it("words review states", () => {
    expect(reviewStateText("APPROVED")).toBe("approved");
    expect(reviewStateText("CHANGES_REQUESTED")).toBe("requested changes");
  });
});

describe("labels and errors", () => {
  it("says conflicts before the merge state, and words review decisions", () => {
    expect(mergeStateText({ mergeable: "CONFLICTING", mergeStateStatus: "BLOCKED", state: "OPEN" })).toBe("Conflicts");
    expect(mergeStateText({ mergeable: "MERGEABLE", mergeStateStatus: "BEHIND", state: "OPEN" })).toBe("Behind base");
    expect(mergeStateText({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", state: "MERGED" })).toBe("Merged");
    expect(mergeStateText({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", state: "OPEN", isDraft: true })).toBe("Draft");
    expect(reviewDecisionText("CHANGES_REQUESTED")).toBe("Changes requested");
    expect(reviewDecisionText(null)).toBe("No review required");
  });

  it("turns a 409 into a reload hint and keeps other messages", () => {
    expect(errorText(Object.assign(new Error("conflict"), { status: 409 }))).toMatch(/Reload/);
    expect(errorText(new Error("Required checks not passing"))).toBe("Required checks not passing");
    expect(errorText("nope")).toMatch(/went wrong/);
  });
});
