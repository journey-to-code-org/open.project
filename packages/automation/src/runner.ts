// The workflow runner (DESIGN.md 2.11, 3.11, D34, ADR 0011). Automation is not a sink: the webhook
// processor writes a job with sink "workflow" (selected by withWorkflowSink below), and the workflow task
// claims those jobs and runs each matching rule as the person who created it, through that person's token
// (ADR 0003). Sinks still never write (ADR 0004). Nothing read from GitHub is stored (ADR 0001): the run log
// holds ids, a status and fixed error text only.
import type { ActingGateways, ProjectItem, RepoGateConfig } from "@open-project/core";
import type { AutomationRule, AutomationRun, Store } from "@open-project/store";
import { backoffMs, registerTask, sanitizeError, type JobEvent, type Logger, type SinkResolver, type WorkerTask } from "@open-project/sync";
import { TRIGGERS } from "./catalog";
import { actionIsNoop, guardRun, isAutomationDenied, matchTrigger } from "./engine";
import { ruleDefOf, type ActionDef, type AutomationRuleDef } from "./rule";

/** Shown on a rule paused because its creator's token stopped working. Only the creator re-enables it. */
export const REAUTH_REASON = "The creator's GitHub sign-in expired. The creator must sign in again and re-enable this rule.";
/** Shown on a rule whose creator signed out (DESIGN.md 5.9, rule 30). */
export const LOGOUT_REASON = "The creator signed out. The creator must sign in again and re-enable this rule.";
/** Shown on a rule whose creator removed their identity link (rule 30). */
export const UNLINK_REASON = "The creator removed their account link. The creator must sign in again and re-enable this rule.";
/** Fixed run-log text for content in a repository automation never writes to (D34, rule 29). */
export const DENIED_ERROR = "Automation is not allowed on this repository";

export interface WorkflowDeps {
  store: Store;
  forUser(githubId: number): Promise<ActingGateways>;
  now: () => number;
  log: Logger;
  /** REPO_GATES (DESIGN.md 5.4). Entries with denyAutomation are refused; potomac-hq is refused regardless. */
  gates?: readonly RepoGateConfig[];
}

/** Where the workflow task claims its jobs: outbox rows whose sink is "workflow", and only those. */
export interface WorkflowJobs {
  claim(o: { limit: number; now: number; leaseMs: number }): Promise<{ id: string; attempts: number; event: JobEvent }[]>;
  complete(id: string): Promise<void>;
  fail(id: string, o: { error: string; nextAttemptAt: number; dead: boolean }): Promise<void>;
}

/** The outbox's "workflow" jobs, claimed with the store's sink filter so no sink's job is ever taken. */
export function storeWorkflowJobs(store: Pick<Store, "claimJobs" | "completeJob" | "failJob">): WorkflowJobs {
  return {
    claim: async (o) => {
      const jobs = await store.claimJobs({ ...o, sink: "workflow" });
      // Defence in depth: a store that ignored the filter must not hand a sink's job to the runner.
      return jobs.filter((j) => j.sink === "workflow").map((j) => ({ id: j.id, attempts: j.attempts, event: j.event as JobEvent }));
    },
    complete: (id) => store.completeJob(id),
    fail: (id, o) => store.failJob(id, o),
  };
}

export type RunOutcome = { ruleId: string; status: AutomationRun["status"] | "not_matched" };

/** True for an error that means the creator's token no longer works: ReauthRequired, or GitHub's 401. */
export function isReauthError(err: unknown): boolean {
  const e = err as { name?: unknown; status?: unknown } | null;
  return e?.name === "ReauthRequired" || e?.status === 401;
}

/** Rules of the event's owner that are enabled and whose trigger matches. */
async function matchingRules(store: Pick<Store, "rulesForOwner">, event: JobEvent): Promise<{ row: AutomationRule; def: AutomationRuleDef }[]> {
  if (!event.owner || !event.nodeId) return [];
  if (event.subject !== "pull_request" && event.subject !== "issue") return [];
  const rows = await store.rulesForOwner(event.owner);
  const out: { row: AutomationRule; def: AutomationRuleDef }[] = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    const def = ruleDefOf(row);
    if (def && matchTrigger(def, event)) out.push({ row, def });
  }
  return out;
}

/** Does any enabled rule match? The SinkResolver adds the "workflow" job only then (DESIGN.md 2.11). */
export async function selectWorkflow(store: Pick<Store, "rulesForOwner">, event: JobEvent): Promise<boolean> {
  return (await matchingRules(store, event)).length > 0;
}

/**
 * Wraps a SinkResolver so that "workflow" is added when an enabled rule matches. Without an inner resolver
 * only "live-feed" is kept from the base names, as JobEventProcessor does without one.
 */
export function withWorkflowSink(store: Pick<Store, "rulesForOwner">, inner?: SinkResolver): SinkResolver {
  return {
    async resolve(event, base) {
      const resolved = inner ? await inner.resolve(event, base) : base.filter((n) => n === "live-feed");
      const rest = resolved.filter((n) => n !== "workflow");
      return (await selectWorkflow(store, event)) ? [...rest, "workflow"] : rest;
    },
  };
}

/** The project item for this content in the rule's project, read as the creator. null when there is none. */
async function findItem(gw: ActingGateways, def: AutomationRuleDef, nodeId: string): Promise<ProjectItem | null> {
  const spec = TRIGGERS[def.trigger];
  let items: { id: string; projectId: string }[];
  if (spec.subject === "pull_request") {
    items = await gw.pulls.itemsFor(nodeId);
  } else {
    const issue = await gw.issues.getByNodeId(nodeId);
    if (!issue) return null;
    items = issue.projectItems;
  }
  const ref = items.find((i) => i.projectId === def.projectNodeId);
  if (!ref) return null;
  const item = await gw.projects.getItem(ref.id);
  if (item.project.id !== def.projectNodeId) return null;
  const c = item.content;
  const type = spec.subject === "pull_request" ? "PULL_REQUEST" : "ISSUE";
  if (c.type !== type || c.id !== nodeId) return null;
  // Re-read state: a PR closed without merging, or an issue reopened since, writes nothing.
  if (c.state !== spec.requiredState) return null;
  if (spec.requiredState === "MERGED" && c.type === "PULL_REQUEST" && c.mergedAt === null) return null;
  return item;
}

async function writeAction(gw: ActingGateways, projectId: string, itemId: string, action: ActionDef): Promise<void> {
  if (action.type === "set_status") await gw.projects.setStatus(projectId, itemId, action.fieldId, action.optionId);
  else await gw.projects.setFieldValue(projectId, itemId, action.fieldId, action.value);
}

async function disableRule(store: Pick<Store, "getRule" | "saveRule">, ruleId: string, reason: string, now: number): Promise<void> {
  const fresh = await store.getRule(ruleId);
  if (!fresh) return;
  await store.saveRule({ ...fresh, enabled: false, disabledReason: reason, updatedAt: now });
}

/** Disables each enabled rule in the list with a reason. Used on logout and unlink (rule 30). Returns the count. */
export async function disableRules(store: Pick<Store, "getRule" | "saveRule">, rules: readonly AutomationRule[], reason: string, now: number): Promise<number> {
  let n = 0;
  for (const r of rules) {
    if (!r.enabled) continue;
    await disableRule(store, r.id, reason, now);
    n += 1;
  }
  return n;
}

async function runRule(deps: WorkflowDeps, row: AutomationRule, def: AutomationRuleDef, event: JobEvent): Promise<RunOutcome> {
  const nodeId = event.nodeId!;
  const record = async (status: AutomationRun["status"], error: string | null = null): Promise<RunOutcome> => {
    await deps.store.recordRun({ ruleId: row.id, deliveryId: event.deliveryId, nodeId, status, error, now: deps.now() });
    return { ruleId: row.id, status };
  };

  let gw: ActingGateways;
  let item: ProjectItem | null;
  try {
    gw = await deps.forUser(row.createdBy);
    item = await findItem(gw, def, nodeId);
  } catch (err) {
    return failure(deps, row, err, record);
  }
  if (!item) return { ruleId: row.id, status: "not_matched" };
  const target: ProjectItem = item;

  const c = target.content;
  const repository = c.type === "ISSUE" || c.type === "PULL_REQUEST" ? c.repository : null;
  if (isAutomationDenied(repository, deps.gates ?? [])) return record("failed", DENIED_ERROR);

  const guarded = await guardRun(deps.store, row.id, nodeId, deps.now());
  if (guarded) return record(guarded);

  const pending = def.actions.filter((a) => !actionIsNoop(target, a));
  if (pending.length === 0) return record("skipped_noop");

  try {
    for (const action of pending) await writeAction(gw, def.projectNodeId, target.id, action);
  } catch (err) {
    return failure(deps, row, err, record);
  }
  return record("ok");
}

async function failure(
  deps: WorkflowDeps,
  row: AutomationRule,
  err: unknown,
  record: (status: AutomationRun["status"], error?: string | null) => Promise<RunOutcome>,
): Promise<RunOutcome> {
  if (isReauthError(err)) {
    const outcome = await record("paused_reauth", "Sign-in expired");
    await disableRule(deps.store, row.id, REAUTH_REASON, deps.now());
    deps.log.warn({ ruleId: row.id }, "automation rule paused: the creator must sign in again");
    return outcome;
  }
  const error = sanitizeError(err);
  deps.log.warn({ ruleId: row.id, error }, "automation run failed");
  const outcome = await record("failed", error);
  // A transient failure is recorded, then thrown, so the job goes through the outbox backoff and retries.
  // The loop guard does not count "failed" runs, so the retry is not skipped_loop.
  if (isTransientError(err)) {
    const status = (err as { status?: unknown }).status;
    throw new TransientRunError(error, typeof status === "number" ? status : undefined);
  }
  return outcome;
}

const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * True for an error that may succeed on a retry: the local budget pause (RateLimitedError, the request was
 * never sent), GitHub's 429 and 5xx, a secondary limit (403 with Retry-After), and network failures.
 * Other 4xx errors and denials cannot succeed on a retry.
 */
export function isTransientError(err: unknown): boolean {
  const e = err as { name?: unknown; status?: unknown; retryAfterSec?: unknown; code?: unknown; message?: unknown; cause?: unknown } | null;
  if (!e) return false;
  if (e.name === "RateLimitedError") return true;
  if (typeof e.status === "number") return TRANSIENT_STATUS.has(e.status) || (e.status === 403 && typeof e.retryAfterSec === "number");
  if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return true;
  if (e.name === "TypeError" && e.message === "fetch failed") return true;
  const cause = e.cause as { code?: unknown } | null | undefined;
  return typeof cause?.code === "string" && NETWORK_CODES.has(cause.code);
}

/** Thrown by a run whose failure may pass on a retry. Carries fixed (sanitized) text and the HTTP status only. */
export class TransientRunError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "TransientRunError";
  }
}

/**
 * Runs every enabled, matching rule for one workflow job, one after another, so the (rule, node) guard
 * sees the run before it. Store failures throw, and the job is retried; a retry inside 120 seconds is
 * then skipped_loop for rules that already ran, so a write is not repeated. A transient GitHub failure
 * (isTransientError) is recorded as failed, the other rules still run, and then the job throws so it retries.
 */
export async function runWorkflowEvent(deps: WorkflowDeps, event: JobEvent): Promise<RunOutcome[]> {
  const rules = await matchingRules(deps.store, event);
  const outcomes: RunOutcome[] = [];
  let transient: TransientRunError | null = null;
  for (const { row, def } of rules) {
    try {
      outcomes.push(await runRule(deps, row, def, event));
    } catch (err) {
      if (!(err instanceof TransientRunError)) throw err;
      transient ??= err;
      outcomes.push({ ruleId: row.id, status: "failed" });
    }
  }
  if (transient) throw transient;
  return outcomes;
}

export interface WorkflowTaskOptions {
  /** The "workflow" jobs. Defaults to storeWorkflowJobs(store). */
  jobs?: WorkflowJobs;
  batch?: number;
  leaseMs?: number;
  maxAttempts?: number;
}

/** Runs enabled rules as the rule's creator. Not an EventSink (section 2.11, D34). */
export function workflowRunner(deps: WorkflowDeps & WorkflowTaskOptions): WorkerTask {
  const batch = deps.batch ?? 20;
  const leaseMs = deps.leaseMs ?? 60_000;
  const maxAttempts = deps.maxAttempts ?? 8;
  const jobs = deps.jobs ?? storeWorkflowJobs(deps.store);
  return {
    name: "workflow",
    everyMs: "continuous",
    async run(now: number) {
      const claimed = await jobs.claim({ limit: batch, now, leaseMs });
      // One at a time: the loop guard reads the run log that the previous job wrote.
      for (const job of claimed) {
        try {
          await runWorkflowEvent(deps, job.event);
        } catch (err) {
          const attempt = Math.max(1, job.attempts);
          const error = sanitizeError(err);
          const dead = attempt >= maxAttempts;
          await jobs.fail(job.id, { error, nextAttemptAt: deps.now() + backoffMs(attempt, Math.floor(Math.random() * 1001)), dead });
          deps.log.warn({ jobId: job.id, attempts: attempt, dead, error }, "workflow job failed");
          continue;
        }
        await jobs.complete(job.id);
      }
    },
  };
}

/** Called by main.ts (DESIGN.md 10.5). Registers the workflow task with the worker. */
export function registerWorkflow(deps: WorkflowDeps & WorkflowTaskOptions): WorkerTask {
  const task = workflowRunner(deps);
  registerTask(task);
  return task;
}
