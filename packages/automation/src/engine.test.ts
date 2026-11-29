import type { RepoGateConfig } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import type { Subject } from "@open-project/sync";
import { describe, expect, it } from "vitest";
import { LOOP_WINDOW_MS, RUNS_PER_HOUR, type TriggerKind } from "./catalog";
import { actionIsNoop, deniedRepositoriesIn, guardRun, isAutomationDenied, matchTrigger } from "./engine";
import type { AutomationRuleDef } from "./rule";
import { runWorkflowEvent } from "./runner";
import {
  CREATOR,
  DONE,
  IN_REVIEW,
  OTHER_PROJECT,
  OWNER,
  PROJECT,
  STATUS_FIELD,
  clock,
  fakeGitHub,
  jobEvent,
  quietLog,
  seedRule,
  statusValue,
} from "./test-support";

const def = (trigger: TriggerKind, p: Partial<AutomationRuleDef> = {}): AutomationRuleDef => ({
  projectNodeId: PROJECT,
  owner: OWNER,
  name: "r",
  trigger,
  actions: [{ type: "set_status", fieldId: STATUS_FIELD, optionId: DONE }],
  ...p,
});

const gate = (repository: string, denyAutomation: boolean): RepoGateConfig => ({
  repository,
  stagingBranch: "staging",
  mainBranch: "main",
  requiredChecks: [],
  changelogFile: null,
  versionFile: null,
  dependabotExempt: false,
  checkAppId: 15368,
  mainMergers: [],
  denyWrites: [],
  denyAutomation,
});

describe("matchTrigger: the trigger table", () => {
  const rows: [subject: Subject, action: string, opened: boolean, merged: boolean, closed: boolean][] = [
    ["pull_request", "opened", true, false, false],
    ["pull_request", "closed", false, true, false],
    ["pull_request", "reopened", false, false, false],
    ["pull_request", "edited", false, false, false],
    ["issue", "closed", false, false, true],
    ["issue", "opened", false, false, false],
    ["issue", "reopened", false, false, false],
    // Loop guard by scope (D19): a project item event never starts a rule, whatever its action.
    ["project_item", "edited", false, false, false],
    ["project_item", "closed", false, false, false],
    ["project_item", "opened", false, false, false],
    ["pull_request_review", "closed", false, false, false],
  ];
  it.each(rows)("%s.%s", (subject, action, opened, merged, closed) => {
    const e = jobEvent({ subject, action, kind: `${subject}.${action}` });
    expect(matchTrigger(def("pull_request.opened"), e)).toBe(opened);
    expect(matchTrigger(def("pull_request.merged"), e)).toBe(merged);
    expect(matchTrigger(def("issue.closed"), e)).toBe(closed);
  });

  it("never matches another owner, a missing node, or an event that names another project", () => {
    const rule = def("pull_request.merged");
    expect(matchTrigger(rule, jobEvent())).toBe(true);
    expect(matchTrigger(rule, jobEvent({ owner: "ACME" }))).toBe(true);
    expect(matchTrigger(rule, jobEvent({ owner: "someone-else" }))).toBe(false);
    expect(matchTrigger(rule, jobEvent({ owner: null }))).toBe(false);
    expect(matchTrigger(rule, jobEvent({ nodeId: null }))).toBe(false);
    expect(matchTrigger(rule, jobEvent({ projectNodeId: OTHER_PROJECT }))).toBe(false);
  });
});

describe("the deny list (D34, rule 29)", () => {
  it("refuses potomac-hq under any owner and any case, with or without REPO_GATES", () => {
    expect(isAutomationDenied("Potomac-Solutions/potomac-hq", [])).toBe(true);
    expect(isAutomationDenied("someone/Potomac-HQ", [])).toBe(true);
    expect(isAutomationDenied("Potomac-Solutions/potomac-hq", [gate("Potomac-Solutions/potomac-hq", false)])).toBe(true);
  });

  it("refuses a repository whose gate entry sets denyAutomation, and allows others", () => {
    const gates = [gate("acme/locked", true), gate("acme/open", false)];
    expect(isAutomationDenied("acme/locked", gates)).toBe(true);
    expect(isAutomationDenied("ACME/Locked", gates)).toBe(true);
    expect(isAutomationDenied("acme/open", gates)).toBe(false);
    expect(isAutomationDenied("acme/app", gates)).toBe(false);
    expect(isAutomationDenied(null, gates)).toBe(true);
  });

  it("lists the denied repositories among a project's items", () => {
    const item = (repository: string) => ({
      id: "i",
      status: null,
      assignees: [],
      fields: [],
      content: { type: "ISSUE" as const, id: "I", number: 1, title: "t", url: "u", state: "OPEN", repository },
    });
    const draft = { id: "d", status: null, assignees: [], fields: [], content: { type: "DRAFT_ISSUE" as const, id: "D", title: "t", body: "" } };
    expect(deniedRepositoriesIn([item("acme/app"), draft], [])).toEqual([]);
    expect(deniedRepositoriesIn([item("acme/app"), item("Potomac-Solutions/potomac-hq"), item("acme/locked")], [gate("acme/locked", true)])).toEqual([
      "Potomac-Solutions/potomac-hq",
      "acme/locked",
    ]);
  });
});

describe("actionIsNoop", () => {
  it("compares the current value for each field kind", () => {
    const set = { type: "set_status" as const, fieldId: STATUS_FIELD, optionId: DONE };
    expect(actionIsNoop({ fields: [statusValue(DONE)] }, set)).toBe(true);
    expect(actionIsNoop({ fields: [statusValue(IN_REVIEW)] }, set)).toBe(false);
    expect(actionIsNoop({ fields: [] }, set)).toBe(false);
    const f = (value: string | number | null, optionIds?: string[]) => ({ fields: [{ fieldId: "F", name: "F", dataType: "X", value, display: "", ...(optionIds ? { optionIds } : {}) }] });
    expect(actionIsNoop(f("hello"), { type: "set_field", fieldId: "F", value: { text: "hello" } })).toBe(true);
    expect(actionIsNoop(f("hello"), { type: "set_field", fieldId: "F", value: { text: "bye" } })).toBe(false);
    expect(actionIsNoop(f(3), { type: "set_field", fieldId: "F", value: { number: 3 } })).toBe(true);
    expect(actionIsNoop(f("3"), { type: "set_field", fieldId: "F", value: { number: 3 } })).toBe(false);
    expect(actionIsNoop(f("2026-11-29"), { type: "set_field", fieldId: "F", value: { date: "2026-11-29" } })).toBe(true);
    expect(actionIsNoop(f("it1"), { type: "set_field", fieldId: "F", value: { iterationId: "it1" } })).toBe(true);
    expect(actionIsNoop(f("a,b", ["a", "b"]), { type: "set_field", fieldId: "F", value: { multiSelectOptionIds: ["b", "a"] } })).toBe(true);
    expect(actionIsNoop(f("a", ["a"]), { type: "set_field", fieldId: "F", value: { multiSelectOptionIds: ["a", "b"] } })).toBe(false);
  });
});

describe("guards", () => {
  it("the loop guard skips a second run of the same rule on the same node within 120 seconds", async () => {
    const c = clock();
    const store = new MemoryStore(c.now);
    const rule = await seedRule(store);
    expect(await guardRun(store, rule.id, "PR_1", c.now())).toBeNull();
    await store.recordRun({ ruleId: rule.id, deliveryId: "d1", nodeId: "PR_1", status: "ok", error: null, now: c.now() });
    c.advance(LOOP_WINDOW_MS - 1);
    expect(await guardRun(store, rule.id, "PR_1", c.now())).toBe("skipped_loop");
    expect(await guardRun(store, rule.id, "PR_2", c.now())).toBeNull();
    c.advance(2);
    expect(await guardRun(store, rule.id, "PR_1", c.now())).toBeNull();
  });

  it("the rate cap skips the 31st run in an hour", async () => {
    const c = clock();
    const store = new MemoryStore(c.now);
    const rule = await seedRule(store);
    for (let i = 0; i < RUNS_PER_HOUR; i++) {
      expect(await guardRun(store, rule.id, `PR_${i}`, c.now())).toBeNull();
      await store.recordRun({ ruleId: rule.id, deliveryId: `d${i}`, nodeId: `PR_${i}`, status: "ok", error: null, now: c.now() });
      c.advance(1_000);
    }
    expect(await guardRun(store, rule.id, "PR_new", c.now())).toBe("skipped_rate");
  });
});

describe("engine through the runner", () => {
  const merged = { nodeId: "PR_1", type: "PULL_REQUEST" as const, state: "MERGED" };

  it("the loop guard: the same event twice writes once and records skipped_loop", async () => {
    const c = clock();
    const store = new MemoryStore(c.now);
    const rule = await seedRule(store);
    const gh = fakeGitHub([merged]);
    const deps = { store, forUser: async () => gh.gw, now: c.now, log: quietLog() };
    expect(await runWorkflowEvent(deps, jobEvent())).toEqual([{ ruleId: rule.id, status: "ok" }]);
    c.advance(1_000);
    expect(await runWorkflowEvent(deps, jobEvent({ deliveryId: "delivery-2" }))).toEqual([{ ruleId: rule.id, status: "skipped_loop" }]);
    expect(gh.writes).toHaveLength(1);
  });

  it("the no-op skip: a value that is already set records skipped_noop and writes nothing", async () => {
    const c = clock();
    const store = new MemoryStore(c.now);
    const rule = await seedRule(store);
    const gh = fakeGitHub([{ ...merged, fields: [statusValue(DONE)] }]);
    const out = await runWorkflowEvent({ store, forUser: async () => gh.gw, now: c.now, log: quietLog() }, jobEvent());
    expect(out).toEqual([{ ruleId: rule.id, status: "skipped_noop" }]);
    expect(gh.writes).toEqual([]);
    expect((await store.listRuns(rule.id, 5)).map((r) => r.status)).toEqual(["skipped_noop"]);
  });

  it("the rate cap: beyond 30 runs an hour the rule records skipped_rate and writes nothing", async () => {
    const c = clock();
    const store = new MemoryStore(c.now);
    const rule = await seedRule(store);
    const contents = Array.from({ length: RUNS_PER_HOUR + 1 }, (_, i) => ({ ...merged, nodeId: `PR_${i}` }));
    const gh = fakeGitHub(contents);
    const deps = { store, forUser: async () => gh.gw, now: c.now, log: quietLog() };
    for (let i = 0; i < RUNS_PER_HOUR; i++) {
      await runWorkflowEvent(deps, jobEvent({ nodeId: `PR_${i}`, deliveryId: `d${i}` }));
      c.advance(60_000);
    }
    expect(gh.writes).toHaveLength(RUNS_PER_HOUR);
    expect(await runWorkflowEvent(deps, jobEvent({ nodeId: `PR_${RUNS_PER_HOUR}`, deliveryId: "last" }))).toEqual([{ ruleId: rule.id, status: "skipped_rate" }]);
    expect(gh.writes).toHaveLength(RUNS_PER_HOUR);
  });

  it("a rule for another project never matches: no write and no run", async () => {
    const c = clock();
    const store = new MemoryStore(c.now);
    const rule = await seedRule(store, { projectNodeId: OTHER_PROJECT });
    const gh = fakeGitHub([merged]); // the PR is only on PROJECT
    const out = await runWorkflowEvent({ store, forUser: async () => gh.gw, now: c.now, log: quietLog() }, jobEvent());
    expect(out).toEqual([{ ruleId: rule.id, status: "not_matched" }]);
    expect(gh.writes).toEqual([]);
    expect(gh.projects.getItem).not.toHaveBeenCalled();
    expect(await store.listRuns(rule.id, 5)).toEqual([]);
  });

  it("only the matching rule of several runs, and disabled rules never run", async () => {
    const c = clock();
    const store = new MemoryStore(c.now);
    await seedRule(store, { id: "rule-merged", trigger: "pull_request.merged" });
    await seedRule(store, { id: "rule-opened", trigger: "pull_request.opened" });
    await seedRule(store, { id: "rule-off", trigger: "pull_request.merged", enabled: false, createdBy: CREATOR + 1 });
    const gh = fakeGitHub([merged]);
    const out = await runWorkflowEvent({ store, forUser: async () => gh.gw, now: c.now, log: quietLog() }, jobEvent());
    expect(out).toEqual([{ ruleId: "rule-merged", status: "ok" }]);
  });
});
