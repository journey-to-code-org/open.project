import type { RepoGateConfig } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import { JobEventProcessor, registeredTasks, resetWorkerRegistry, type JobEvent } from "@open-project/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOOP_WINDOW_MS } from "./catalog";
import { DENIED_ERROR, registerWorkflow, withWorkflowSink, workflowRunner, type WorkflowJobs } from "./runner";
import { OWNER, ReauthRequired, clock, fakeGitHub, jobEvent, quietLog, seedRule, type ContentFixture } from "./test-support";

/** An in-memory "workflow" job queue: claim returns pending jobs once, until they fail and come back. */
function jobQueue(events: JobEvent[]) {
  const pending = events.map((event, i) => ({ id: `job-${i}`, attempts: 0, event }));
  const done: string[] = [];
  const failed: { id: string; error: string; dead: boolean }[] = [];
  const jobs: WorkflowJobs = {
    claim: vi.fn(async ({ limit }) => pending.splice(0, limit).map((j) => ({ ...j, attempts: j.attempts + 1 }))),
    complete: vi.fn(async (id: string) => {
      done.push(id);
    }),
    fail: vi.fn(async (id: string, o) => {
      failed.push({ id, error: o.error, dead: o.dead });
    }),
  };
  return { jobs, done, failed, push: (e: JobEvent) => pending.push({ id: `job-${pending.length + done.length + failed.length}`, attempts: 0, event: e }) };
}

async function setup(contents: ContentFixture[], gates: RepoGateConfig[] = []) {
  const c = clock();
  const store = new MemoryStore(c.now);
  const gh = fakeGitHub(contents);
  const forUser = vi.fn(async (_id: number) => gh.gw);
  return { c, store, gh, forUser, base: { store, forUser, now: c.now, log: quietLog(), gates } };
}

afterEach(() => resetWorkerRegistry());

describe("the workflow task", () => {
  it("is a continuous worker task named workflow, not an event sink", () => {
    const task = workflowRunner({ store: new MemoryStore(), forUser: async () => fakeGitHub([]).gw, now: Date.now, log: quietLog() });
    expect(task.name).toBe("workflow");
    expect(task.everyMs).toBe("continuous");
    expect("handle" in task).toBe(false);
  });

  it("registerWorkflow registers the task with the worker", () => {
    const q = jobQueue([]);
    registerWorkflow({ store: new MemoryStore(), forUser: async () => fakeGitHub([]).gw, now: Date.now, log: quietLog(), jobs: q.jobs });
    expect(registeredTasks().map((t) => t.name)).toEqual(["workflow"]);
  });

  it("end to end: the processor writes a workflow job, and the task claims only that job from the outbox", async () => {
    const { store, gh, base, c } = await setup([{ nodeId: "PR_1", type: "PULL_REQUEST", state: "MERGED" }]);
    const rule = await seedRule(store);
    const processor = new JobEventProcessor({ enqueue: (input) => store.enqueueEvent(input) }, quietLog(), {
      resolver: withWorkflowSink(store),
      now: c.now,
    });
    const payload = {
      action: "closed",
      pull_request: { node_id: "PR_1", merged: true },
      repository: { node_id: "R_1", owner: { login: OWNER } },
      organization: { login: OWNER },
      installation: { id: 1 },
    };
    expect(await processor.process("pull_request", "gh-delivery-1", payload)).toBe("queued");

    await workflowRunner(base).run(c.now()); // default job source: the store, sink "workflow" only
    expect(gh.projects.setStatus).toHaveBeenCalledTimes(1);
    expect((await store.listRuns(rule.id, 5)).map((r) => r.status)).toEqual(["ok"]);

    // The live-feed job is still there for the outbox worker; the workflow job is done.
    const left = await store.claimJobs({ limit: 10, now: c.now(), leaseMs: 1_000 });
    expect(left.map((j) => j.sink)).toEqual(["live-feed"]);
  });

  it("selects no workflow job for a project item event, so a rule's own write cannot start a rule", async () => {
    const { store, c } = await setup([]);
    await seedRule(store);
    const processor = new JobEventProcessor({ enqueue: (input) => store.enqueueEvent(input) }, quietLog(), { resolver: withWorkflowSink(store), now: c.now });
    const payload = {
      action: "edited",
      projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_project1", content_node_id: "PR_1" },
      organization: { login: OWNER },
      installation: { id: 1 },
    };
    expect(await processor.process("projects_v2_item", "gh-delivery-2", payload)).toBe("queued");
    const jobs = await store.claimJobs({ limit: 10, now: c.now(), leaseMs: 1_000 });
    expect(jobs.map((j) => j.sink)).toContain("live-feed");
    expect(jobs.map((j) => j.sink)).not.toContain("workflow");
  });

  it("a PR closed without merge is skipped: no write and no run recorded", async () => {
    const { store, gh, base, c } = await setup([{ nodeId: "PR_1", type: "PULL_REQUEST", state: "CLOSED", mergedAt: null }]);
    const rule = await seedRule(store);
    const q = jobQueue([jobEvent()]);
    await workflowRunner({ ...base, jobs: q.jobs }).run(c.now());
    expect(q.done).toEqual(["job-0"]);
    expect(gh.writes).toEqual([]);
    expect(await store.listRuns(rule.id, 5)).toEqual([]);
  });

  it("paused_reauth recovers only when the creator re-enables the rule", async () => {
    const { store, gh, forUser, base, c } = await setup([
      { nodeId: "PR_1", type: "PULL_REQUEST", state: "MERGED" },
      { nodeId: "PR_2", type: "PULL_REQUEST", state: "MERGED" },
    ]);
    const rule = await seedRule(store);
    forUser.mockRejectedValueOnce(new ReauthRequired());
    const q = jobQueue([jobEvent()]);
    const task = workflowRunner({ ...base, jobs: q.jobs });
    await task.run(c.now());
    expect((await store.getRule(rule.id))?.enabled).toBe(false);

    // The creator signs in again (forUser works now), but the rule stays paused.
    c.advance(LOOP_WINDOW_MS + 1);
    q.push(jobEvent({ nodeId: "PR_2", deliveryId: "delivery-2" }));
    await task.run(c.now());
    expect(gh.writes).toEqual([]);
    expect((await store.listRuns(rule.id, 5)).map((r) => r.status)).toEqual(["paused_reauth"]);

    // The creator re-enables it (the PATCH route); the next event runs.
    const paused = (await store.getRule(rule.id))!;
    await store.saveRule({ ...paused, enabled: true, disabledReason: null });
    q.push(jobEvent({ nodeId: "PR_2", deliveryId: "delivery-3" }));
    await task.run(c.now());
    expect(gh.writes).toHaveLength(1);
    expect((await store.listRuns(rule.id, 1))[0]?.status).toBe("ok");
  });

  it("the loop-guard key is (rule, node)", async () => {
    const { store, gh, base, c } = await setup([
      { nodeId: "PR_1", type: "PULL_REQUEST", state: "MERGED" },
      { nodeId: "PR_2", type: "PULL_REQUEST", state: "MERGED" },
    ]);
    await seedRule(store, { id: "rule-aaaa" });
    await seedRule(store, { id: "rule-bbbb", actions: [{ type: "set_field", fieldId: "F_note", value: { text: "merged" } }] });
    const q = jobQueue([jobEvent({ deliveryId: "d1" }), jobEvent({ deliveryId: "d2", nodeId: "PR_2" }), jobEvent({ deliveryId: "d3" })]);
    await workflowRunner({ ...base, jobs: q.jobs }).run(c.now());

    const statuses = async (id: string) => (await store.listRuns(id, 10)).map((r) => `${r.nodeId}:${r.status}`).sort();
    // Same rule, same node: the second run is skipped. Same rule, another node: runs. Another rule, same node: runs.
    expect(await statuses("rule-aaaa")).toEqual(["PR_1:ok", "PR_1:skipped_loop", "PR_2:ok"]);
    expect(await statuses("rule-bbbb")).toEqual(["PR_1:ok", "PR_1:skipped_loop", "PR_2:ok"]);
    expect(gh.writes).toHaveLength(4);
    expect(q.done).toEqual(["job-0", "job-1", "job-2"]);
  });

  it("a potomac-hq fixture performs zero writes, with no REPO_GATES entry at all", async () => {
    const { store, gh, base, c } = await setup([
      { nodeId: "PR_1", type: "PULL_REQUEST", state: "MERGED", repository: "Potomac-Solutions/potomac-hq" },
      { nodeId: "I_1", type: "ISSUE", state: "CLOSED", repository: "Potomac-Solutions/potomac-hq" },
    ]);
    const merged = await seedRule(store, { id: "rule-merged", owner: "Potomac-Solutions" });
    const closed = await seedRule(store, { id: "rule-closed", owner: "Potomac-Solutions", trigger: "issue.closed" });
    const q = jobQueue([
      jobEvent({ owner: "Potomac-Solutions" }),
      jobEvent({ owner: "Potomac-Solutions", subject: "issue", kind: "issue.closed", nodeId: "I_1", deliveryId: "d2" }),
    ]);
    await workflowRunner({ ...base, jobs: q.jobs }).run(c.now());
    expect(gh.writes).toEqual([]);
    expect(gh.projects.setStatus).not.toHaveBeenCalled();
    expect(gh.projects.setFieldValue).not.toHaveBeenCalled();
    expect(await store.listRuns(merged.id, 5)).toMatchObject([{ status: "failed", error: DENIED_ERROR }]);
    expect(await store.listRuns(closed.id, 5)).toMatchObject([{ status: "failed", error: DENIED_ERROR }]);
  });

  it("a repository whose REPO_GATES entry sets denyAutomation performs zero writes", async () => {
    const gate: RepoGateConfig = {
      repository: "acme/locked",
      stagingBranch: "staging",
      mainBranch: "main",
      requiredChecks: [],
      changelogFile: null,
      versionFile: null,
      dependabotExempt: false,
      checkAppId: 15368,
      mainMergers: [],
      denyWrites: [],
      denyAutomation: true,
    };
    const { store, gh, base, c } = await setup([{ nodeId: "PR_1", type: "PULL_REQUEST", state: "MERGED", repository: "acme/locked" }], [gate]);
    await seedRule(store);
    const q = jobQueue([jobEvent()]);
    await workflowRunner({ ...base, jobs: q.jobs }).run(c.now());
    expect(gh.writes).toEqual([]);
  });

  it("a store failure fails the job with fixed text and a backoff, and a later attempt is retried", async () => {
    const { store, base, c } = await setup([{ nodeId: "PR_1", type: "PULL_REQUEST", state: "MERGED" }]);
    await seedRule(store);
    vi.spyOn(store, "rulesForOwner").mockRejectedValueOnce(new Error("connection reset by postgres://user:pw@db"));
    const q = jobQueue([jobEvent()]);
    await workflowRunner({ ...base, jobs: q.jobs }).run(c.now());
    expect(q.failed).toEqual([{ id: "job-0", error: "Error", dead: false }]);
    expect(q.done).toEqual([]);
    const call = vi.mocked(q.jobs.fail).mock.calls[0];
    expect(call?.[1].nextAttemptAt).toBeGreaterThanOrEqual(c.now() + 5_000);
  });

  it("the eighth failed attempt is dead", async () => {
    const { store, base, c } = await setup([]);
    vi.spyOn(store, "rulesForOwner").mockRejectedValue(new Error("down"));
    const jobs: WorkflowJobs = {
      claim: async () => [{ id: "job-x", attempts: 8, event: jobEvent() }],
      complete: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    await workflowRunner({ ...base, jobs }).run(c.now());
    expect(jobs.fail).toHaveBeenCalledWith("job-x", expect.objectContaining({ dead: true }));
  });
});
