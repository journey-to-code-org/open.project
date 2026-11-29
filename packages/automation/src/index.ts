// Automation rules: model, validation, trigger matching, and the workflow runner (DESIGN.md 4.7, WP-AUTOMATION).
// Automation is not an event sink. workflowRunner is a worker task (DESIGN.md 2.11, D34, ADR 0011).
export * from "./catalog";
export { validateRule, toStoredDefinition, ruleDefOf, type ActionDef, type AutomationRuleDef, type StoredDefinition } from "./rule";
export { matchTrigger, isAutomationDenied, deniedRepositoriesIn, actionIsNoop, guardRun } from "./engine";
export {
  workflowRunner,
  registerWorkflow,
  runWorkflowEvent,
  storeWorkflowJobs,
  selectWorkflow,
  withWorkflowSink,
  disableRules,
  isReauthError,
  isTransientError,
  TransientRunError,
  REAUTH_REASON,
  LOGOUT_REASON,
  UNLINK_REASON,
  DENIED_ERROR,
  type WorkflowDeps,
  type WorkflowJobs,
  type WorkflowTaskOptions,
  type RunOutcome,
} from "./runner";

import { registerWorkflow } from "./runner";

/** The Wave 0 name for registerWorkflow (DESIGN.md 10.5 calls it registerWorkflow). */
export const register = registerWorkflow;
