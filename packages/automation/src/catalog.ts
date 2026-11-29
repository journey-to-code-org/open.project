// The trigger and action catalog (DESIGN.md 3.11, D19, ADR 0011).
// Three triggers and two actions. No trigger is a project_item event, so a rule's own writes (project
// field values) can never start a rule: that is the first half of the loop guard (D19).

export type TriggerKind = "pull_request.opened" | "pull_request.merged" | "issue.closed";

export interface TriggerSpec {
  /** The JobEvent subject that can start this trigger. Never "project_item" (D19). */
  subject: "pull_request" | "issue";
  /** The JobEvent action. pull_request.merged arrives as "closed"; the runner confirms the merge on GitHub. */
  action: string;
  /** The content state the runner must read back before it writes, so a stale event writes nothing. */
  requiredState: "OPEN" | "MERGED" | "CLOSED";
  label: string;
}

export const TRIGGERS: Readonly<Record<TriggerKind, TriggerSpec>> = Object.freeze({
  "pull_request.opened": { subject: "pull_request", action: "opened", requiredState: "OPEN", label: "A pull request is opened" },
  "pull_request.merged": { subject: "pull_request", action: "closed", requiredState: "MERGED", label: "A pull request is merged" },
  "issue.closed": { subject: "issue", action: "closed", requiredState: "CLOSED", label: "An issue is closed" },
});

export const TRIGGER_KINDS = Object.keys(TRIGGERS) as TriggerKind[];

export const ACTION_TYPES = ["set_status", "set_field"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** Rule limits (DESIGN.md 3.11, 4.7). */
export const MIN_ACTIONS = 1;
export const MAX_ACTIONS = 5;
export const MAX_NAME_LENGTH = 80;

/** Second half of the loop guard: one run of a rule per node in this window (skipped_loop). */
export const LOOP_WINDOW_MS = 120_000;
/** Runs an hour per rule before skipped_rate. */
export const RUNS_PER_HOUR = 30;
export const HOUR_MS = 3_600_000;

/**
 * Repositories that automation never writes to, whatever REPO_GATES says (D34, rule 29). Matched on the
 * repository name, case-insensitively, under any owner, so a renamed owner or a fork is refused too.
 */
export const ALWAYS_DENIED_REPOSITORY_NAMES: readonly string[] = Object.freeze(["potomac-hq"]);
