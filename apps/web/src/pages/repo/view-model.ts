// Pure helpers for the repository pages (WP-WEB-REPO). No DOM and no network, so they are unit tested.

import type { MilestoneInfo } from "@open-project/core";

export type Visibility = "PUBLIC" | "PRIVATE" | "INTERNAL" | null;

// ---- issue filters (URL query <-> API filter) ----

export interface IssueListFilter {
  state: "open" | "closed" | "all";
  label: string | null;
  milestone: number | null;
  assignee: string | null;
}

export const DEFAULT_ISSUE_FILTER: IssueListFilter = { state: "open", label: null, milestone: null, assignee: null };

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** The query part of a location hash ("#/repos/o/r/issues?state=closed" gives "state=closed"). */
export function hashQuery(hash: string): string {
  const at = hash.indexOf("?");
  return at === -1 ? "" : hash.slice(at + 1);
}

/** Reads the issue filter from a URL query. Unknown or malformed values fall back to the default. */
export function parseIssueFilter(queryText: string): IssueListFilter {
  const q = new URLSearchParams(queryText);
  const state = q.get("state");
  const label = (q.get("label") ?? "").trim().slice(0, 100);
  const milestoneText = q.get("milestone") ?? "";
  const milestone = /^[1-9][0-9]{0,9}$/.test(milestoneText) && Number(milestoneText) <= 2147483647 ? Number(milestoneText) : null;
  const assignee = (q.get("assignee") ?? "").trim().replace(/^@/, "");
  return {
    state: state === "closed" || state === "all" ? state : "open",
    label: label || null,
    milestone,
    assignee: LOGIN_RE.test(assignee) ? assignee : null,
  };
}

/** Writes the filter as a URL query, leaving defaults out so the URL stays short. Inverse of parseIssueFilter. */
export function formatIssueFilter(filter: IssueListFilter): string {
  const q = new URLSearchParams();
  if (filter.state !== "open") q.set("state", filter.state);
  if (filter.label) q.set("label", filter.label);
  if (filter.milestone !== null) q.set("milestone", String(filter.milestone));
  if (filter.assignee) q.set("assignee", filter.assignee);
  return q.toString();
}

/** The api/repos.ts listIssues filter for one page. */
export function issueFilterToApi(
  filter: IssueListFilter,
  cursor: string | null,
): { states?: ("OPEN" | "CLOSED")[]; labels?: string[]; milestoneNumber?: string; assignee?: string; cursor?: string } {
  return {
    states: filter.state === "open" ? ["OPEN"] : filter.state === "closed" ? ["CLOSED"] : ["OPEN", "CLOSED"],
    ...(filter.label ? { labels: [filter.label] } : {}),
    ...(filter.milestone !== null ? { milestoneNumber: String(filter.milestone) } : {}),
    ...(filter.assignee ? { assignee: filter.assignee } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

// ---- the public-visibility decision (rule 6, section 5.0) ----

export interface PublicWriteDecision {
  /** Show VisibilityWarning before the confirm button. True for PUBLIC and for unknown visibility. */
  showWarning: boolean;
  /** Offer the confirm button. False until visibility has loaded. */
  canConfirm: boolean;
  /** The visibilityConfirm value the write sends. */
  visibilityConfirm: "PUBLIC" | undefined;
  /** True when the write must go through an explicit confirmation step first. */
  needsConfirmStep: boolean;
}

/**
 * Every write on a PUBLIC repository goes through a confirmation step that shows VisibilityWarning, and
 * sends visibilityConfirm "PUBLIC". Unknown visibility (null) blocks the write until it loads.
 * Private and internal repositories write directly.
 */
export function publicWriteDecision(visibility: Visibility): PublicWriteDecision {
  if (visibility === null) return { showWarning: true, canConfirm: false, visibilityConfirm: undefined, needsConfirmStep: true };
  if (visibility === "PUBLIC") return { showWarning: true, canConfirm: true, visibilityConfirm: "PUBLIC", needsConfirmStep: true };
  return { showWarning: false, canConfirm: true, visibilityConfirm: undefined, needsConfirmStep: false };
}

// ---- write policy (REPO_GATES denyWrites, D24 and D40) ----

export type WriteArea = "labels" | "milestones" | "branches" | "settings";

export function writesAllowed(denyWrites: readonly WriteArea[] | undefined, area: WriteArea): boolean {
  return !(denyWrites ?? []).includes(area);
}

// ---- labels ----

/** Six hex digits, with or without "#", in lower case. Null for anything else (the server's $color rule). */
export function normaliseLabelColor(input: string): string | null {
  const text = input.trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(text) ? text.toLowerCase() : null;
}

/** Adds the id when absent and removes it when present. Order is kept. */
export function toggleId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
}

export function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/**
 * A key for a set of ids that is the same for the same set, whatever the order and whichever array holds it.
 * An editor resets its unsaved selection only when this key changes, so a re-read of the issue (after a sibling
 * editor saves, on a live invalidation or a reconnect) keeps choices the person has not saved yet.
 */
export function idSetKey(ids: readonly string[]): string {
  return [...new Set(ids)].sort().join(",");
}

// ---- milestones ----

/** The YYYY-MM-DD date of a GitHub DateTime, read in UTC because GitHub stores due dates at midnight UTC. */
export function dueDateInput(dueOn: string | null): string {
  if (!dueOn) return "";
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(dueOn);
  return m?.[1] ?? "";
}

/** True for an empty value or a real calendar date in YYYY-MM-DD form. */
export function isValidDueDate(ymd: string): boolean {
  if (ymd === "") return true;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

export interface MilestoneForm {
  title: string;
  description: string;
  dueOn: string;
  state: "open" | "closed";
}

export function milestoneForm(m: MilestoneInfo | null): MilestoneForm {
  return {
    title: m?.title ?? "",
    description: m?.description ?? "",
    dueOn: dueDateInput(m?.dueOn ?? null),
    state: m?.state === "CLOSED" ? "closed" : "open",
  };
}

/**
 * Only the fields that changed, for PATCH. A cleared due date is sent as null (clearing is VERIFY against
 * GitHub). Returns null when nothing changed.
 */
export function milestonePatch(
  original: MilestoneInfo,
  form: MilestoneForm,
): { title?: string; description?: string; dueOn?: string | null; state?: "open" | "closed" } | null {
  const before = milestoneForm(original);
  const patch: { title?: string; description?: string; dueOn?: string | null; state?: "open" | "closed" } = {};
  const title = form.title.trim();
  if (title !== before.title) patch.title = title;
  if (form.description !== before.description) patch.description = form.description;
  if (form.dueOn !== before.dueOn) patch.dueOn = form.dueOn === "" ? null : form.dueOn;
  if (form.state !== before.state) patch.state = form.state;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** "3 of 5 closed" style progress, or null when the milestone has no issues. */
export function milestoneProgress(m: Pick<MilestoneInfo, "openIssues" | "closedIssues">): { percent: number; text: string } | null {
  const total = m.openIssues + m.closedIssues;
  if (total === 0) return null;
  return { percent: Math.round((m.closedIssues / total) * 100), text: `${m.closedIssues} of ${total} closed` };
}

// ---- sub-issues ----

export function subIssueProgress(completed: number, total: number): string | null {
  if (total === 0) return null;
  return `${completed} of ${total} sub-issues completed`;
}

/** An issue number typed by the person: "12" or "#12". Null when it is not a positive number. */
export function parseIssueNumber(text: string): number | null {
  const t = text.trim().replace(/^#/, "");
  if (!/^[1-9][0-9]{0,9}$/.test(t)) return null;
  const n = Number(t);
  return n <= 2147483647 ? n : null;
}

// ---- live invalidations ----

export type RepoArea = "issues" | "issue" | "labels" | "milestones" | "overview";

/** Whether an invalidation kind ("issue.closed", "label.created", "reconnect") should refetch an area. */
export function invalidates(kind: string, area: RepoArea): boolean {
  if (kind === "reconnect") return true;
  const subject = kind.split(".")[0] ?? "";
  switch (area) {
    case "issues":
    case "issue":
      return subject === "issue" || subject === "sub_issue" || subject === "label" || subject === "milestone";
    case "labels":
      return subject === "label";
    case "milestones":
      return subject === "milestone" || subject === "issue";
    case "overview":
      return false;
  }
}
