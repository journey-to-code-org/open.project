// The engine: trigger matching, the deny list, the guards and the no-op check (DESIGN.md 3.11, D19, D34).
// Pure functions, plus guard checks that read the run log. Nothing here talks to GitHub.
import type { ProjectItem, RepoGateConfig } from "@open-project/core";
import type { AutomationRun, Store } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { ALWAYS_DENIED_REPOSITORY_NAMES, HOUR_MS, LOOP_WINDOW_MS, RUNS_PER_HOUR, TRIGGERS } from "./catalog";
import type { ActionDef, AutomationRuleDef } from "./rule";

const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Does this event start this rule? pull_request.merged matches subject pull_request with action closed;
 * the runner confirms on GitHub that the pull request merged, so a PR closed without merging writes
 * nothing. A project_item event never matches any rule (D19), and an event that names a different project
 * or owner never matches.
 */
export function matchTrigger(rule: AutomationRuleDef, event: JobEvent): boolean {
  const spec = TRIGGERS[rule.trigger];
  if (!spec) return false;
  if (event.subject === "project_item") return false;
  if (event.subject !== spec.subject || event.action !== spec.action) return false;
  if (!event.nodeId) return false;
  if (!event.owner || !sameLogin(event.owner, rule.owner)) return false;
  if (event.projectNodeId !== null && event.projectNodeId !== rule.projectNodeId) return false;
  return true;
}

/**
 * Is automation refused for this repository ("owner/name")? Yes for potomac-hq under any owner, and for
 * every REPO_GATES entry with denyAutomation (D34, rule 29). An unknown repository (null) is refused too:
 * the runner only writes when it knows where the content lives.
 */
export function isAutomationDenied(repository: string | null, gates: readonly RepoGateConfig[]): boolean {
  if (!repository) return true;
  const name = repository.split("/")[1] ?? repository;
  if (ALWAYS_DENIED_REPOSITORY_NAMES.some((n) => sameLogin(n, name))) return true;
  return gates.some((g) => g.denyAutomation && sameLogin(g.repository, repository));
}

/** The repositories of a project's issue and pull request items that automation refuses. */
export function deniedRepositoriesIn(items: readonly ProjectItem[], gates: readonly RepoGateConfig[]): string[] {
  const denied = new Set<string>();
  for (const item of items) {
    const c = item.content;
    if ((c.type === "ISSUE" || c.type === "PULL_REQUEST") && isAutomationDenied(c.repository, gates)) denied.add(c.repository);
  }
  return [...denied].sort();
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");

/** True when the item already holds the value the action would write (idempotence, skipped_noop). */
export function actionIsNoop(item: Pick<ProjectItem, "fields">, action: ActionDef): boolean {
  const current = item.fields.find((f) => f.fieldId === action.fieldId);
  if (action.type === "set_status") return current?.value === action.optionId;
  if (!current) return false;
  const v = action.value;
  if (v.text !== undefined) return current.value === v.text;
  if (v.number !== undefined) return typeof current.value === "number" && current.value === v.number;
  if (v.date !== undefined) return typeof current.value === "string" && current.value.slice(0, 10) === v.date;
  if (v.singleSelectOptionId !== undefined) return current.value === v.singleSelectOptionId;
  if (v.iterationId !== undefined) return current.value === v.iterationId;
  if (v.multiSelectOptionIds !== undefined) return sameIds(current.optionIds ?? [], v.multiSelectOptionIds);
  return false;
}

/**
 * The run-log guards, in order. The loop guard key is (rule id, node id): a second run of the same rule
 * on the same node within 120 seconds is skipped_loop. Beyond 30 runs an hour a rule is skipped_rate.
 * Returns null when the run may go ahead.
 */
export async function guardRun(
  store: Pick<Store, "hasRecentRunForNode" | "countRunsSince">,
  ruleId: string,
  nodeId: string,
  now: number,
): Promise<Extract<AutomationRun["status"], "skipped_loop" | "skipped_rate"> | null> {
  if (await store.hasRecentRunForNode(ruleId, nodeId, now - LOOP_WINDOW_MS)) return "skipped_loop";
  if ((await store.countRunsSince(ruleId, now - HOUR_MS)) >= RUNS_PER_HOUR) return "skipped_rate";
  return null;
}
