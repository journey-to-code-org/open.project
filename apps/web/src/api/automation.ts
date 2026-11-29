// Automation rules (DESIGN.md 5.8, WP-AUTOMATION). The web app does not import the server-side automation
// package, so the types are declared here. Rules run on the server as the person who created them.
import { path, request } from "./client";

export type AutomationTrigger = "pull_request.opened" | "pull_request.merged" | "issue.closed";

/** The FieldValueInput shape (section 5.1): exactly one key. */
export type AutomationFieldValue =
  | { text: string }
  | { number: number }
  | { date: string }
  | { singleSelectOptionId: string }
  | { multiSelectOptionIds: string[] }
  | { iterationId: string };

export type AutomationAction =
  | { type: "set_status"; fieldId: string; optionId: string }
  | { type: "set_field"; fieldId: string; value: AutomationFieldValue };

/** Labels for the three triggers (D19), in the order a form lists them. */
export const AUTOMATION_TRIGGERS: { value: AutomationTrigger; label: string }[] = [
  { value: "pull_request.opened", label: "A pull request is opened" },
  { value: "pull_request.merged", label: "A pull request is merged" },
  { value: "issue.closed", label: "An issue is closed" },
];

/** Limits the server enforces (section 4.7). */
export const AUTOMATION_LIMITS = { minActions: 1, maxActions: 5, maxNameLength: 80 } as const;

export interface AutomationRuleView {
  id: string;
  name: string;
  /** null when the stored rule no longer validates; the server never runs such a rule. */
  trigger: AutomationTrigger | null;
  enabled: boolean;
  /** Why the app disabled the rule (sign-in expired, creator signed out). Only the creator can re-enable it. */
  disabledReason: string | null;
  actions: AutomationAction[];
  /** True when the signed-in person created the rule, so they may rename, enable, disable or delete it. */
  createdByViewer?: boolean;
  projectNodeId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AutomationRunView {
  id: number;
  deliveryId: string;
  nodeId: string;
  status: "ok" | "failed" | "skipped_loop" | "skipped_rate" | "skipped_noop" | "paused_reauth";
  error: string | null;
  createdAt: number;
}

/** Plain-language text for each run status, for the run log. */
export const AUTOMATION_RUN_STATUS_TEXT: Record<AutomationRunView["status"], string> = {
  ok: "Ran",
  failed: "Failed",
  skipped_loop: "Skipped: already ran for this item in the last two minutes",
  skipped_rate: "Skipped: more than 30 runs this hour",
  skipped_noop: "Skipped: the value was already set",
  paused_reauth: "Paused: the creator must sign in again",
};

export async function listAutomations(projectId: string): Promise<{ rules: AutomationRuleView[] }> {
  const rules = await request<AutomationRuleView[]>("GET", `/api/automations?projectId=${encodeURIComponent(projectId)}`);
  return { rules };
}

async function findRule(projectId: string, ruleId: string): Promise<AutomationRuleView> {
  const { rules } = await listAutomations(projectId);
  const rule = rules.find((r) => r.id === ruleId);
  if (!rule) throw new Error("The rule was saved, but it could not be read back. Reload the page.");
  return rule;
}

/** Creates a rule acting as the signed-in person, then reads it back from the list. */
export async function createAutomation(
  projectId: string,
  input: { name: string; trigger: AutomationTrigger; actions: unknown[] },
): Promise<AutomationRuleView> {
  const { id } = await request<{ id: string }>("POST", "/api/automations", {
    projectId,
    name: input.name,
    trigger: input.trigger,
    actions: input.actions,
  });
  return findRule(projectId, id);
}

/** Renames, enables or disables a rule. Only its creator may (403 otherwise). */
export async function updateAutomation(
  projectId: string,
  ruleId: string,
  input: { enabled?: boolean; name?: string },
): Promise<AutomationRuleView> {
  const body: { enabled?: boolean; name?: string } = {};
  if (input.enabled !== undefined) body.enabled = input.enabled;
  if (input.name !== undefined) body.name = input.name;
  await request<void>("PATCH", path("/api/automations/:id", { id: ruleId }), body);
  return findRule(projectId, ruleId);
}

/** Deletes a rule. Only its creator may (403 otherwise). The UI confirms first. */
export async function deleteAutomation(_projectId: string, ruleId: string): Promise<void> {
  await request<void>("DELETE", path("/api/automations/:id", { id: ruleId }));
}

export async function automationRuns(_projectId: string, ruleId: string, limit = 20): Promise<{ runs: AutomationRunView[] }> {
  const runs = await request<AutomationRunView[]>("GET", `${path("/api/automations/:id/runs", { id: ruleId })}?limit=${limit}`);
  return { runs };
}
