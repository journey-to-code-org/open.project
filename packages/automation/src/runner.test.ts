import { MemoryStore } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { REAUTH_REASON, disableRules, isTransientError, LOGOUT_REASON, runWorkflowEvent, selectWorkflow, withWorkflowSink, workflowRunner } from "./runner";
import {
  CREATOR,
  DONE,
  PROJECT,
  ReauthRequired,
  STATUS_FIELD,
  StatusError,
  clock,
  fakeGitHub,
  jobEvent,
  quietLog,
  seedRule,
  type ContentFixture,
} from "./test-support";

const merged: ContentFixture = { nodeId: "PR_1", type: "PULL_REQUEST", state: "MERGED" };

async function setup(contents: ContentFixture[] = [merged], ghOpts: Parameters<typeof fakeGitHub>[1] = {}) {
  const c = clock();
  const store = new MemoryStore(c.now);
  const gh = fakeGitHub(contents, ghOpts);
  const forUser = vi.fn(async (_id: number) => gh.gw);
  const log = quietLog();
  return { c, store, gh, forUser, log, deps: { store, forUser, now: c.now, log } };
}

describe("runner", () => {
  it("set_status calls setStatus with the project, item, field and option ids, as the rule's creator", async () => {
    const { store, gh, forUser, deps } = await setup();
    const rule = await seedRule(store);
    expect(await runWorkflowEvent(deps, jobEvent())).toEqual([{ ruleId: rule.id, status: "ok" }]);
    expect(forUser).toHaveBeenCalledWith(CREATOR);
    expect(gh.projects.setStatus).toHaveBeenCalledWith(PROJECT, "PVTI_PR_1", STATUS_FIELD, DONE);
    expect(gh.writes).toHaveLength(1);
    const runs = await store.listRuns(rule.id, 5);
    expect(runs).toMatchObject([{ status: "ok", nodeId: "PR_1", deliveryId: "delivery-1", error: null }]);
  });

  it("set_field calls setFieldValue with the value, and skips an action whose value is already set", async () => {
    const { store, gh, deps } = await setup([
      { ...merged, fields: [{ fieldId: "F_points", name: "Points", dataType: "NUMBER", value: 5, display: "5" }] },
    ]);
    await seedRule(store, {
      actions: [
        { type: "set_field", fieldId: "F_points", value: { number: 5 } },
        { type: "set_field", fieldId: "F_note", value: { text: "shipped" } },
      ],
    });
    await runWorkflowEvent(deps, jobEvent());
    expect(gh.writes).toEqual([{ op: "setFieldValue", args: [PROJECT, "PVTI_PR_1", "F_note", { text: "shipped" }] }]);
  });

  it("issue.closed reads the issue's project items and sets the status", async () => {
    const { store, gh, deps } = await setup([{ nodeId: "I_1", type: "ISSUE", state: "CLOSED" }]);
    await seedRule(store, { trigger: "issue.closed" });
    const out = await runWorkflowEvent(deps, jobEvent({ subject: "issue", kind: "issue.closed", nodeId: "I_1" }));
    expect(out[0]?.status).toBe("ok");
    expect(gh.issues.getByNodeId).toHaveBeenCalledWith("I_1");
    expect(gh.projects.setStatus).toHaveBeenCalledWith(PROJECT, "PVTI_I_1", STATUS_FIELD, DONE);
  });

  it("pull_request.opened acts only while the pull request is still open", async () => {
    const { store, gh, deps } = await setup([{ nodeId: "PR_1", type: "PULL_REQUEST", state: "OPEN" }, { nodeId: "PR_2", type: "PULL_REQUEST", state: "CLOSED" }]);
    await seedRule(store, { trigger: "pull_request.opened" });
    expect((await runWorkflowEvent(deps, jobEvent({ action: "opened", kind: "pull_request.opened" })))[0]?.status).toBe("ok");
    expect((await runWorkflowEvent(deps, jobEvent({ action: "opened", kind: "pull_request.opened", nodeId: "PR_2" })))[0]?.status).toBe("not_matched");
    expect(gh.writes).toHaveLength(1);
  });

  it("ReauthRequired pauses the rule: paused_reauth, disabled with a reason, and no write", async () => {
    const { store, gh, forUser, deps } = await setup();
    const rule = await seedRule(store);
    forUser.mockRejectedValueOnce(new ReauthRequired());
    expect(await runWorkflowEvent(deps, jobEvent())).toEqual([{ ruleId: rule.id, status: "paused_reauth" }]);
    expect(gh.writes).toEqual([]);
    const after = await store.getRule(rule.id);
    expect(after?.enabled).toBe(false);
    expect(after?.disabledReason).toBe(REAUTH_REASON);
    expect((await store.listRuns(rule.id, 5)).map((r) => r.status)).toEqual(["paused_reauth"]);
  });

  it("token loss mid-run (GitHub answers 401 to the write) also pauses and disables the rule", async () => {
    const { store, deps } = await setup([merged], { setStatusError: new StatusError(401, "Bad credentials") });
    const rule = await seedRule(store);
    expect((await runWorkflowEvent(deps, jobEvent()))[0]?.status).toBe("paused_reauth");
    expect((await store.getRule(rule.id))?.disabledReason).toBe(REAUTH_REASON);
  });

  it("a GraphQL error records failed with fixed text and does not disable the rule", async () => {
    const { store, deps } = await setup([merged], { setStatusError: new StatusError(422, "Field ghp_secretvalue1234 is invalid") });
    const rule = await seedRule(store);
    expect((await runWorkflowEvent(deps, jobEvent()))[0]?.status).toBe("failed");
    const runs = await store.listRuns(rule.id, 5);
    expect(runs).toMatchObject([{ status: "failed", error: "HTTP 422" }]);
    expect(runs[0]?.error).not.toContain("ghp_");
    const after = await store.getRule(rule.id);
    expect(after?.enabled).toBe(true);
    expect(after?.disabledReason).toBeNull();
  });

  it("a GitHub error without a status records the error class only", async () => {
    const { store, gh, deps } = await setup();
    gh.projects.setStatus.mockRejectedValueOnce(new TypeError("https://hooks.example/secret broke"));
    const rule = await seedRule(store);
    await runWorkflowEvent(deps, jobEvent());
    expect((await store.listRuns(rule.id, 1))[0]?.error).toBe("TypeError");
  });
});

describe("transient failures are retried through the outbox", () => {
  class RateLimitedError extends Error {
    constructor() {
      super("budget paused");
      this.name = "RateLimitedError";
    }
  }

  it("a 502 on the write records failed, fails the job with a backoff, and the retry writes", async () => {
    const { store, gh, deps, c } = await setup();
    const rule = await seedRule(store);
    gh.projects.setStatus.mockRejectedValueOnce(new StatusError(502, "GitHub is unavailable"));
    const fail = vi.fn(async () => {});
    const complete = vi.fn(async () => {});
    const job = { id: "job-1", attempts: 1, event: jobEvent() };
    const claim = vi.fn().mockResolvedValueOnce([job]).mockResolvedValueOnce([{ ...job, attempts: 2 }]).mockResolvedValue([]);
    const task = workflowRunner({ ...deps, jobs: { claim, complete, fail } });

    await task.run(c.now());
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith("job-1", expect.objectContaining({ error: "HTTP 502", dead: false }));
    expect((await store.listRuns(rule.id, 5)).map((r) => r.status)).toEqual(["failed"]);
    expect((await store.getRule(rule.id))?.enabled).toBe(true);

    // The retry inside 120 seconds is not skipped_loop: the failed run wrote nothing.
    c.advance(30_000);
    await task.run(c.now());
    expect(complete).toHaveBeenCalledWith("job-1");
    expect(gh.writes).toHaveLength(1);
    expect((await store.listRuns(rule.id, 5)).map((r) => r.status)).toEqual(["ok", "failed"]);
  });

  it("the local budget pause (RateLimitedError) is retried too", async () => {
    const { store, gh, deps } = await setup();
    await seedRule(store);
    gh.projects.setStatus.mockRejectedValueOnce(new RateLimitedError());
    await expect(runWorkflowEvent(deps, jobEvent())).rejects.toThrow();
    expect(gh.writes).toEqual([]);
  });

  it("classifies retryable errors", () => {
    expect(isTransientError(new StatusError(429))).toBe(true);
    expect(isTransientError(new StatusError(503))).toBe(true);
    expect(isTransientError(Object.assign(new Error("secondary"), { status: 403, retryAfterSec: 60 }))).toBe(true);
    expect(isTransientError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientError(new StatusError(422))).toBe(false);
    expect(isTransientError(new StatusError(403))).toBe(false);
    expect(isTransientError(new TypeError("https://hooks.example/secret broke"))).toBe(false);
  });
});

describe("workflow sink selection (DESIGN.md 2.11)", () => {
  it("selects workflow only when an enabled rule's trigger matches", async () => {
    const store = new MemoryStore();
    expect(await selectWorkflow(store, jobEvent())).toBe(false);
    await seedRule(store, { enabled: false });
    expect(await selectWorkflow(store, jobEvent())).toBe(false);
    await seedRule(store, { id: "rule-0002" });
    expect(await selectWorkflow(store, jobEvent())).toBe(true);
    expect(await selectWorkflow(store, jobEvent({ action: "opened" }))).toBe(false);
    expect(await selectWorkflow(store, jobEvent({ subject: "project_item", action: "closed" }))).toBe(false);
    expect(await selectWorkflow(store, jobEvent({ owner: "other" }))).toBe(false);
  });

  it("withWorkflowSink appends workflow to the inner resolver's names, once", async () => {
    const store = new MemoryStore();
    await seedRule(store);
    const inner = { resolve: vi.fn(async () => ["live-feed", "discord:123", "workflow"]) };
    const resolver = withWorkflowSink(store, inner);
    expect(await resolver.resolve(jobEvent(), ["live-feed", "discord"])).toEqual(["live-feed", "discord:123", "workflow"]);
    expect(await resolver.resolve(jobEvent({ action: "edited" }), ["live-feed", "discord"])).toEqual(["live-feed", "discord:123"]);
    expect(await withWorkflowSink(store).resolve(jobEvent(), ["live-feed", "discord"])).toEqual(["live-feed", "workflow"]);
  });
});

describe("disableRules (logout and unlink, rule 30)", () => {
  it("disables each enabled rule with the reason and leaves disabled ones alone", async () => {
    const store = new MemoryStore();
    const a = await seedRule(store, { id: "rule-aaaa" });
    const b = await seedRule(store, { id: "rule-bbbb", enabled: false, disabledReason: REAUTH_REASON });
    expect(await disableRules(store, [a, b], LOGOUT_REASON, 5)).toBe(1);
    expect(await store.getRule(a.id)).toMatchObject({ enabled: false, disabledReason: LOGOUT_REASON, updatedAt: 5 });
    expect((await store.getRule(b.id))?.disabledReason).toBe(REAUTH_REASON);
  });
});
