// Pure helpers for the pull request pages (WP-WEB-PULLS). No React here, so view-model.test.ts covers them.
import {
  evaluateGates,
  type Actor,
  type CheckItem,
  type CheckState,
  type DeploymentInfo,
  type GateId,
  type GateResult,
  type PullSummary,
  type RepoGateConfig,
  type ReviewThread,
} from "@open-project/core";
import type { MergeMethod, PullGateFacts, PullStateFilter, ReviewEvent } from "../../api/pulls";

export type Gate = GateResult["gates"][number];

export const NO_CONFIG_MESSAGE =
  "This repository has no release gate configuration, so open.project does not merge its pull requests. Merge on GitHub instead.";

/** The same fact, worded for the queue, where it is information and not an error. */
export const NO_CONFIG_QUEUE_NOTE = "You can review pull requests here. Merging happens on GitHub, because this repository has no release gates set up.";

// ---- labels ----

export function reviewDecisionText(decision: string | null): string {
  switch (decision) {
    case "APPROVED":
      return "Approved";
    case "CHANGES_REQUESTED":
      return "Changes requested";
    case "REVIEW_REQUIRED":
      return "Review required";
    default:
      return "No review required";
  }
}

export function checksText(state: CheckState | null): string {
  switch (state) {
    case "SUCCESS":
      return "Passing";
    case "FAILURE":
      return "Failing";
    case "PENDING":
      return "Running";
    default:
      return "No checks";
  }
}

/** Mergeability in words. Conflicts win over the merge state (MergeStateStatus, schema:17100-17124). */
export function mergeStateText(pull: Pick<PullSummary, "mergeable" | "mergeStateStatus" | "state"> & { isDraft?: boolean }): string {
  if (pull.state === "MERGED") return "Merged";
  if (pull.state === "CLOSED") return "Closed";
  if (pull.isDraft) return "Draft";
  if (pull.mergeable === "CONFLICTING") return "Conflicts";
  switch (pull.mergeStateStatus) {
    case "CLEAN":
      return "Ready";
    case "HAS_HOOKS":
      return "Ready (hooks)";
    case "UNSTABLE":
      return "Ready (non-required checks failing)";
    case "BEHIND":
      return "Behind base";
    case "BLOCKED":
      return "Blocked";
    case "DIRTY":
      return "Conflicts";
    case "DRAFT":
      return "Draft";
    default:
      return "Checking";
  }
}

export function pullStateText(pull: Pick<PullSummary, "state" | "isDraft">): string {
  if (pull.state === "MERGED") return "Merged";
  if (pull.state === "CLOSED") return "Closed";
  return pull.isDraft ? "Draft" : "Open";
}

// ---- the queue ----

export interface QueueFilter {
  state: PullStateFilter;
  base: string;
  author: string;
}

const STATE_FILTERS: readonly PullStateFilter[] = ["open", "closed", "merged", "all"];
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

/** True for a branch name the server accepts ($branch: the pattern, and never ".."). */
export function isBranchName(name: string): boolean {
  return BRANCH.test(name) && !name.includes("..");
}

/** The queue filter from the query part of the hash ("#/repos/o/r/pulls?state=merged&base=staging"). */
export function parseQueueFilter(hash: string): QueueFilter {
  const query = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  const params = new URLSearchParams(query);
  const state = params.get("state");
  const base = (params.get("base") ?? "").trim();
  return {
    state: STATE_FILTERS.includes(state as PullStateFilter) ? (state as PullStateFilter) : "open",
    base: isBranchName(base) ? base : "",
    author: (params.get("author") ?? "").trim().slice(0, 39),
  };
}

/** The query string for a filter, without defaults, so the plain tab address stays clean. */
export function formatQueueFilter(filter: QueueFilter): string {
  const params = new URLSearchParams();
  if (filter.state !== "open") params.set("state", filter.state);
  if (filter.base) params.set("base", filter.base);
  if (filter.author) params.set("author", filter.author);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/** GitHub's pull request list has no author argument, so the queue filters the loaded pages by login. */
export function filterByAuthor<T extends { author: string | null }>(items: T[], author: string): T[] {
  const wanted = author.trim().replace(/^@/, "").toLowerCase();
  if (!wanted) return items;
  return items.filter((item) => (item.author ?? "").toLowerCase() === wanted);
}

/**
 * Gates a summary decides on its own. Checks, the changelog, the version and the typed confirm need the
 * pull request page, so the queue does not show them.
 */
export const QUEUE_GATE_IDS: readonly GateId[] = [
  "config",
  "base-allowed",
  "release-head",
  "cross-repo",
  "open",
  "not-draft",
  "mergeable",
  "merge-state",
  "main-merger",
];

export interface QueueGates {
  gates: Gate[];
  /** The first gate that fails, or null when every gate the queue can judge passes. */
  blocking: Gate | null;
}

/** evaluateGates over what a summary knows, keeping only the gates that summary decides exactly. */
export function queueGates(pull: PullSummary, config: RepoGateConfig | null, viewerLogin: string | null): QueueGates {
  if (!config) {
    const gate: Gate = { id: "config", passed: false, message: NO_CONFIG_MESSAGE };
    return { gates: [gate], blocking: gate };
  }
  const result = evaluateGates({
    config,
    baseRef: pull.baseRef,
    headRef: pull.headRef,
    isDraft: pull.isDraft,
    state: pull.state,
    mergeable: pull.mergeable,
    authorLogin: pull.author,
    isCrossRepository: pull.isCrossRepository,
    headRepository: pull.headRepository,
    mergeStateStatus: pull.mergeStateStatus,
    viewerLogin,
    // Unknown from a summary. The gates that read these are not shown in the queue.
    allowedMethods: [],
    method: null,
    viewerDidAuthor: false,
    changedFiles: [],
    checks: { headOid: pull.headOid, checks: [] },
    headVersion: null,
    mainUnreleasedHasEntries: null,
    headVersionHasEntries: null,
    confirm: null,
  });
  const gates = result.gates.filter((gate) => QUEUE_GATE_IDS.includes(gate.id));
  return { gates, blocking: gates.find((gate) => !gate.passed) ?? null };
}

// ---- merging ----

export const MERGE_METHOD_TEXT: Record<MergeMethod, string> = {
  MERGE: "Create a merge commit",
  SQUASH: "Squash and merge",
  REBASE: "Rebase and merge",
};

/** A merge into the main branch needs the version typed out (DESIGN.md 5.4, gate "confirm"). */
export function requiresTypedVersion(facts: PullGateFacts | null): boolean {
  return facts !== null && facts.baseRef === facts.config.mainBranch;
}

/**
 * Every gate for the chosen method and typed version, from the same evaluateGates the server runs again on
 * merge. Without a configuration the only gate is "config", which fails (default-deny).
 */
export function mergeGateResult(facts: PullGateFacts | null, method: MergeMethod | null, typedVersion: string): GateResult {
  if (!facts) return { ok: false, gates: [{ id: "config", passed: false, message: NO_CONFIG_MESSAGE }] };
  return evaluateGates({ ...facts, method, confirm: requiresTypedVersion(facts) ? typedVersion : null });
}

/** The merge button is enabled only when every gate passes and the repository visibility is known. */
export function canMerge(result: GateResult, visibilityKnown: boolean, busy: boolean): boolean {
  return result.ok && result.gates.length > 0 && visibilityKnown && !busy;
}

/**
 * The preselected method: a merge commit for a release, so staging and main keep one history; squash for a
 * feature branch. Only methods the repository allows are offered (schema:33847, 34185, 34367).
 */
export function defaultMergeMethod(allowed: readonly MergeMethod[], release: boolean): MergeMethod | null {
  const order: MergeMethod[] = release ? ["MERGE", "SQUASH", "REBASE"] : ["SQUASH", "MERGE", "REBASE"];
  return order.find((method) => allowed.includes(method)) ?? null;
}

export const NO_METHOD_MESSAGE = "The repository allows no merge method.";

/**
 * Gates shown on the page before the dialog opens. The typed version is entered in the dialog, so its gate
 * is left out here; the method is the one the dialog will preselect.
 */
export function pageGates(facts: PullGateFacts | null): Gate[] {
  if (!facts) return [{ id: "config", passed: false, message: NO_CONFIG_MESSAGE }];
  const method = defaultMergeMethod(facts.allowedMethods, requiresTypedVersion(facts));
  return mergeGateResult(facts, method, "")
    .gates.filter((gate) => gate.id !== "confirm")
    .map((gate) => (gate.id === "merge-method" && method === null ? { ...gate, message: NO_METHOD_MESSAGE } : gate));
}

// ---- reviews ----

export const REVIEW_EVENTS: readonly { event: ReviewEvent; label: string }[] = [
  { event: "COMMENT", label: "Comment" },
  { event: "APPROVE", label: "Approve" },
  { event: "REQUEST_CHANGES", label: "Request changes" },
];

export const SELF_APPROVAL_NOTE = "You opened this pull request, and GitHub does not let authors approve their own pull requests.";

/** Approve is disabled on one's own pull request (PullRequest.viewerDidAuthor, schema:28185). */
export function reviewEventDisabled(event: ReviewEvent, viewerDidAuthor: boolean): boolean {
  return event === "APPROVE" && viewerDidAuthor;
}

/** Request changes and comment need a body; approve does not (DESIGN.md 5.6). */
export function reviewBodyError(event: ReviewEvent, body: string): string | null {
  if (body.length > 65536) return "The review is too long.";
  if (event === "APPROVE") return null;
  if (body.trim() !== "") return null;
  return event === "REQUEST_CHANGES" ? "Say what needs to change before you request changes." : "Write a comment before you submit it.";
}

/**
 * True when the pull request's head is no longer the head the person was shown. A live re-read replaces
 * pull.headOid, so a review or merge must send the head it recorded when it started (expectedHeadOid), and
 * the page must stop the submit until the person has looked at the new commits.
 */
export function headMoved(seenHeadOid: string | null, currentHeadOid: string | null): boolean {
  return seenHeadOid !== currentHeadOid;
}

/** The notice shown when new commits arrived after the person started, or null when the head is unchanged. */
export function headMovedNotice(seenHeadOid: string | null, currentHeadOid: string | null): string | null {
  if (!headMoved(seenHeadOid, currentHeadOid)) return null;
  if (currentHeadOid === null) return "The head branch changed after you started. Read the pull request again before you submit.";
  return `New commits were pushed after you started (${shortOid(seenHeadOid)} to ${shortOid(currentHeadOid)}). Read them before you submit.`;
}

/** Suggestions without the author (GitHub refuses that request) and without people already asked. */
export function reviewerCandidates(found: Actor[], pull: { author: string | null; reviewRequests: Actor[] }): Actor[] {
  const asked = new Set(pull.reviewRequests.map((actor) => actor.id));
  const author = (pull.author ?? "").toLowerCase();
  return found.filter((actor) => !asked.has(actor.id) && actor.login.toLowerCase() !== author);
}

// ---- diffs ----

export type DiffLineKind = "hunk" | "context" | "add" | "del" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** Line number in the base file (deleted and context lines). */
  oldLine: number | null;
  /** Line number in the head file (added and context lines). */
  newLine: number | null;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses GitHub's REST patch (unified diff hunks, no file headers). Line numbers follow the hunk headers,
 * so an inline comment can name the line GitHub expects (addPullRequestReviewThread line and side).
 */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of patch.split("\n")) {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const hunk = HUNK.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      out.push({ kind: "hunk", text, oldLine: null, newLine: null });
      continue;
    }
    if (text.startsWith("\\")) {
      out.push({ kind: "meta", text: text.slice(1).trim(), oldLine: null, newLine: null });
      continue;
    }
    // Outside a hunk: nothing but the empty string after a trailing newline.
    if (oldLeft <= 0 && newLeft <= 0) continue;
    if (text.startsWith("+")) {
      out.push({ kind: "add", text: text.slice(1), oldLine: null, newLine });
      newLine++;
      newLeft--;
    } else if (text.startsWith("-")) {
      out.push({ kind: "del", text: text.slice(1), oldLine, newLine: null });
      oldLine++;
      oldLeft--;
    } else {
      // A context line starts with a space; some tools strip it from empty lines.
      out.push({ kind: "context", text: text.startsWith(" ") ? text.slice(1) : text, oldLine, newLine });
      oldLine++;
      newLine++;
      oldLeft--;
      newLeft--;
    }
  }
  return out;
}

export type Side = "LEFT" | "RIGHT";

/** Where a comment on this line goes: the head side for added and context lines, the base side for deletions. */
export function anchorOf(line: DiffLine): { side: Side; line: number } | null {
  if ((line.kind === "add" || line.kind === "context") && line.newLine !== null) return { side: "RIGHT", line: line.newLine };
  if (line.kind === "del" && line.oldLine !== null) return { side: "LEFT", line: line.oldLine };
  return null;
}

function lineMatches(line: DiffLine, side: Side, number: number): boolean {
  if (side === "RIGHT") return (line.kind === "add" || line.kind === "context") && line.newLine === number;
  return (line.kind === "del" || line.kind === "context") && line.oldLine === number;
}

/** True when the diff shows that line on that side, so GitHub can place a comment there. */
export function isCommentable(lines: DiffLine[], side: Side, number: number): boolean {
  return lines.some((line) => lineMatches(line, side, number));
}

/**
 * Puts each thread under the diff line it belongs to. Outdated threads, threads without a line and threads
 * whose line is not in the loaded diff are returned in `unplaced`, so the page still shows them.
 */
export function placeThreads(lines: DiffLine[], threads: ReviewThread[]): { byLine: Map<number, ReviewThread[]>; unplaced: ReviewThread[] } {
  const byLine = new Map<number, ReviewThread[]>();
  const unplaced: ReviewThread[] = [];
  for (const thread of threads) {
    const line = thread.line;
    const index = thread.outdated || line === null ? -1 : lines.findIndex((candidate) => lineMatches(candidate, thread.side, line));
    if (index < 0) unplaced.push(thread);
    else byLine.set(index, [...(byLine.get(index) ?? []), thread]);
  }
  return { byLine, unplaced };
}

/** A patch above this many lines is collapsed until the person asks for it. */
export const LARGE_DIFF_LINES = 1500;

// ---- changelog pull requests ----

export const BRANCH_TYPES = ["feat", "fix", "chore", "docs"] as const;
export type BranchType = (typeof BRANCH_TYPES)[number];

const SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
const SUBJECT = /^(feat|fix|chore|docs)(\([A-Za-z0-9._/-]+\))?!?: \S/;
const APP_NAME = /open[\s._-]?project/i;

/** A branch slug from free text: lower case, words joined by "-", at most 60 characters. */
export function suggestSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 60)
    .replace(/-+$/, "");
}

export function branchFor(type: BranchType, slug: string): string {
  return `${type}/${slug}`;
}

/** Branch names follow conventions.md:11: feat, fix, chore or docs, then a lower-case slug. */
export function slugError(slug: string): string | null {
  if (slug === "") return "Name the branch.";
  if (!SLUG.test(slug)) return "Use lower-case letters, digits and dashes, starting with a letter or digit (at most 60).";
  return null;
}

/** One line, at most 300 characters, not a heading or a version. The server adds the "- " bullet. */
export function changelogLineError(line: string): string | null {
  const text = line.trim();
  if (text === "") return "Write the changelog line.";
  if (/[\r\n]/.test(line)) return "The changelog line must be one line.";
  if (line.length > 300) return "Keep the changelog line to 300 characters.";
  if (text.startsWith("#") || text.startsWith("[")) return "The line may not start with # or [.";
  return null;
}

/** The title is the commit subject: a type prefix, one line, no app name (conventions.md:47-51). */
export function changelogTitleError(title: string): string | null {
  if (title.trim() === "") return "Write a title.";
  if (/[\r\n]/.test(title)) return "The title must be one line.";
  if (title.length > 256) return "Keep the title to 256 characters.";
  if (!SUBJECT.test(title)) return 'Start with a type, such as "feat: " or "fix(board): ".';
  if (APP_NAME.test(title)) return "Leave the app's name out of the commit subject.";
  return null;
}

// ---- checks and deployments ----

export const CHECK_STATE_TEXT: Record<CheckState, string> = { SUCCESS: "Passed", FAILURE: "Failed", PENDING: "Pending" };

export function checkCounts(checks: CheckItem[]): Record<CheckState, number> {
  const counts: Record<CheckState, number> = { SUCCESS: 0, FAILURE: 0, PENDING: 0 };
  for (const check of checks) counts[check.state]++;
  return counts;
}

const CHECK_ORDER: Record<CheckState, number> = { FAILURE: 0, PENDING: 1, SUCCESS: 2 };

/** Failing first, then pending, then passed; by name within each. */
export function sortChecks(checks: CheckItem[]): CheckItem[] {
  return [...checks].sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state] || a.name.localeCompare(b.name));
}

/** The newest deployment for each environment, newest first. */
export function latestPerEnvironment(deployments: DeploymentInfo[]): DeploymentInfo[] {
  const sorted = [...deployments].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const seen = new Set<string>();
  return sorted.filter((deployment) => {
    const key = deployment.environment || "(no environment)";
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** DeploymentStatusState in words (schema:8199-8223). NO_STATUS is core's value for no status yet. */
export function deployStateText(state: string): string {
  switch (state) {
    case "SUCCESS":
      return "Deployed";
    case "FAILURE":
    case "ERROR":
      return "Failed";
    case "INACTIVE":
      return "Inactive";
    case "PENDING":
    case "QUEUED":
    case "WAITING":
      return "Waiting";
    case "IN_PROGRESS":
      return "Deploying";
    case "NO_STATUS":
      return "No status yet";
    default:
      return state.toLowerCase();
  }
}

/** Why the release pull request cannot be opened now, or null when it can. */
export function releasePrBlocker(status: { aheadBy: number; staging: { version: string | null }; openReleasePr: { number: number } | null }): string | null {
  if (status.openReleasePr) return `Release pull request #${status.openReleasePr.number} is already open.`;
  if (status.staging.version === null) return "The staging version could not be read.";
  if (status.aheadBy === 0) return "Staging has no commits that main lacks.";
  return null;
}

// ---- errors ----

/** The text to show for a failed request. A moved head gets a reload hint (409, DESIGN.md 5.5). */
export function errorText(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 409) return "The pull request changed after it was loaded. Reload it and try again.";
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong. Try again.";
}

/**
 * A link target only when it is http or https. Check and deployment URLs can be set by anyone with status
 * access, so javascript: and data: targets are dropped (rule 23).
 */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function shortOid(oid: string | null): string {
  return oid ? oid.slice(0, 7) : "unknown";
}

/** PullRequestReviewState in words, for "@login approved". */
export function reviewStateText(state: string): string {
  switch (state) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "requested changes";
    case "COMMENTED":
      return "commented";
    case "DISMISSED":
      return "was dismissed";
    case "PENDING":
      return "has a pending review";
    default:
      return state.toLowerCase();
  }
}

/** REST file status in words (added, removed, modified, renamed, copied, changed, unchanged). */
export function fileStatusText(status: string): string {
  switch (status) {
    case "added":
      return "added";
    case "removed":
      return "deleted";
    case "renamed":
      return "renamed";
    default:
      return status;
  }
}

/**
 * Why update-branch is not offered, mirroring the server: never staging from main, and not where REPO_GATES
 * denies branch writes (rule 29). Null when it is offered.
 */
export function updateBranchBlocker(
  pull: { state: string; baseRef: string; headRef: string; headOid: string | null },
  config: RepoGateConfig | null,
): string | null {
  if (pull.state !== "OPEN") return "Only an open pull request can be updated.";
  if (pull.headOid === null) return "The head branch is gone.";
  if (config && pull.baseRef === config.mainBranch && pull.headRef === config.stagingBranch) {
    return `${config.stagingBranch} is not updated from ${config.mainBranch} here.`;
  }
  if (config?.denyWrites.includes("branches")) return `Branch writes from open.project are turned off for ${config.repository}.`;
  return null;
}

/** Swaps the type prefix of a title when the branch type changes, if the title still uses the old one. */
export function retitle(title: string, from: BranchType, to: BranchType): string {
  if (from === to) return title;
  return new RegExp(`^${from}(?=[(!:])`).test(title) ? `${to}${title.slice(from.length)}` : title;
}

/** Short local date and time for an ISO timestamp, or the raw text when it does not parse. */
export function whenText(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
