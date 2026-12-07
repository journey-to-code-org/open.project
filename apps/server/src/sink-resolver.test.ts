import { MemoryStore, type AutomationRule } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { createSinkResolver } from "./sink-resolver";

const event = (p: Partial<JobEvent>): JobEvent => ({
  deliveryId: "d",
  kind: "project_item.edited",
  subject: "project_item",
  action: "edited",
  installationId: 1,
  owner: "acme",
  nodeId: "PVTI_1",
  projectNodeId: "PVT_1",
  contentNodeId: "I_1",
  repositoryNodeId: null,
  headSha: null,
  ...p,
});

const rule = (p: Partial<AutomationRule> & Pick<AutomationRule, "id">): AutomationRule => ({
  owner: "acme",
  projectNodeId: "PVT_1",
  name: "Done on merge",
  enabled: true,
  definition: { trigger: "pull_request.merged" },
  createdBy: 7,
  disabledReason: null,
  createdAt: 0,
  updatedAt: 0,
  ...p,
});

async function seeded() {
  const store = new MemoryStore();
  await store.setChannelProject({ channelId: "111", guildId: "g", projectId: "PVT_1", owner: "acme", installationId: 1, linkedBy: 7 });
  await store.setChannelProject({ channelId: "222", guildId: "g", projectId: "PVT_other", owner: "acme", installationId: 1, linkedBy: 7 });
  await store.setChannelRepo({ channelId: "333", repositoryFullName: "acme/web", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 });
  await store.setChatChannel({ id: "a".repeat(64), platform: "slack", projectNodeId: "PVT_1", owner: "acme", installationId: 1, webhookUrlSealed: "v1:x", linkedBy: 7, createdAt: 0 });
  return store;
}

describe("createSinkResolver", () => {
  it("expands a project item into one Discord job per project channel and one chat job per mapping", async () => {
    const store = await seeded();
    const r = createSinkResolver({ store, discord: true, chat: true });
    expect(await r.resolve(event({}), ["live-feed", "discord", "chat"])).toEqual(["live-feed", "discord:111", `chat:${"a".repeat(64)}`]);
  });

  it("routes pull request and check events to channels mapped to the repository", async () => {
    const store = await seeded();
    const r = createSinkResolver({ store, discord: true, chat: true });
    const pr = event({ subject: "pull_request", kind: "pull_request.opened", action: "opened", projectNodeId: null, repositoryNodeId: "R_1" });
    expect(await r.resolve(pr, ["live-feed", "discord"])).toEqual(["live-feed", "discord:333"]);
    const check = event({ subject: "check_suite", kind: "check_suite.completed", action: "completed", projectNodeId: null, repositoryNodeId: "R_other" });
    expect(await r.resolve(check, ["live-feed", "discord"])).toEqual(["live-feed"]);
  });

  it("writes no Discord or chat jobs when those sinks are not running", async () => {
    const store = await seeded();
    const r = createSinkResolver({ store, discord: false, chat: false });
    expect(await r.resolve(event({}), ["live-feed", "discord", "chat"])).toEqual(["live-feed"]);
  });

  it("does not add a channel the base list did not select", async () => {
    const store = await seeded();
    const r = createSinkResolver({ store, discord: true, chat: true });
    expect(await r.resolve(event({}), ["live-feed"])).toEqual(["live-feed"]);
  });

  it("adds workflow when the selector matches a pull request or issue event, and never asks for project items", async () => {
    const store = await seeded();
    await store.saveRule(rule({ id: "r-off", enabled: false }));
    await store.saveRule(rule({ id: "r-on" }));
    // A stand-in for automation's selectWorkflow: enabled rules of the event's owner, trigger "closed".
    const selectWorkflow = vi.fn(async (e: JobEvent) =>
      (await store.rulesForOwner(e.owner!)).some((r) => r.enabled && e.action === "closed"),
    );
    const r = createSinkResolver({ store, discord: false, chat: false, selectWorkflow });
    const closed = event({ subject: "pull_request", kind: "pull_request.closed", action: "closed", projectNodeId: null, nodeId: "PR_1" });
    expect(await r.resolve(closed, ["live-feed", "discord"])).toEqual(["live-feed", "workflow"]);
    const issueClosed = event({ subject: "issue", kind: "issue.closed", action: "closed", projectNodeId: null, nodeId: "I_1" });
    expect(await r.resolve(issueClosed, ["live-feed"])).toEqual(["live-feed", "workflow"]);

    const opened = event({ subject: "pull_request", kind: "pull_request.opened", action: "opened", projectNodeId: null });
    expect(await r.resolve(opened, ["live-feed", "discord"])).toEqual(["live-feed"]);
    selectWorkflow.mockClear();
    expect(await r.resolve(event({}), ["live-feed", "discord", "chat"])).toEqual(["live-feed"]);
    expect(await r.resolve(event({ subject: "check_run", kind: "check_run.completed", action: "completed" }), ["live-feed"])).toEqual(["live-feed"]);
    expect(selectWorkflow).not.toHaveBeenCalled();
  });

  it("keeps the other jobs and writes no workflow job when the selector throws", async () => {
    const store = await seeded();
    await store.setChannelRepo({ channelId: "444", repositoryFullName: "acme/api", repositoryNodeId: "R_2", defaultCategoryId: null, linkedBy: 7 });
    const log = { warn: vi.fn(), error: vi.fn() };
    const r = createSinkResolver({ store, discord: true, chat: false, log, selectWorkflow: async () => { throw new Error("not implemented: matchTrigger"); } });
    const pr = event({ subject: "pull_request", kind: "pull_request.closed", action: "closed", projectNodeId: null, repositoryNodeId: "R_2" });
    expect(await r.resolve(pr, ["live-feed", "discord"])).toEqual(["live-feed", "discord:444"]);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.warn.mock.calls[0])).not.toContain("not implemented");
  });

  it("writes no workflow job without a selector, or for an event without an owner", async () => {
    const store = await seeded();
    await store.saveRule(rule({ id: "r1" }));
    const closed = event({ subject: "pull_request", kind: "pull_request.closed", action: "closed", projectNodeId: null });
    expect(await createSinkResolver({ store, discord: false, chat: false }).resolve(closed, ["live-feed", "discord"])).toEqual(["live-feed"]);
    const always = vi.fn(async () => true);
    const r = createSinkResolver({ store, discord: false, chat: false, selectWorkflow: always });
    expect(await r.resolve({ ...closed, owner: null }, ["live-feed"])).toEqual(["live-feed"]);
    expect(always).not.toHaveBeenCalled();
  });
});

describe("createSinkResolver tracker sinks (ADR 0012)", () => {
  const issue = event({ subject: "issue", kind: "issue.edited", action: "edited", projectNodeId: null, repositoryNodeId: "R_1", nodeId: "I_1" });

  it("adds the link sinks of an issue event when the base selects tracker, and asks nobody otherwise", async () => {
    const store = await seeded();
    const sinkNames = vi.fn(async () => ["tracker:link1"]);
    const r = createSinkResolver({ store, discord: false, chat: false, tracker: { sinkNames } });
    expect(await r.resolve(issue, ["live-feed", "tracker"])).toEqual(["live-feed", "tracker:link1"]);
    expect(sinkNames).toHaveBeenCalledWith(issue);
    sinkNames.mockClear();
    expect(await r.resolve(issue, ["live-feed"])).toEqual(["live-feed"]);
    expect(sinkNames).not.toHaveBeenCalled();
    // Without a tracker option, the base name adds nothing.
    expect(await createSinkResolver({ store, discord: false, chat: false }).resolve(issue, ["live-feed", "tracker"])).toEqual(["live-feed"]);
  });

  it("fails the resolve when the tracker lookup throws, so the webhook is redelivered (fail closed, D-resolver)", async () => {
    const store = await seeded();
    const log = { warn: vi.fn(), error: vi.fn() };
    const tracker = {
      sinkNames: vi.fn(async (): Promise<string[]> => {
        throw new Error("connection to db-host failed");
      }),
    };
    const r = createSinkResolver({ store, discord: true, chat: false, tracker, log });
    await expect(r.resolve(event({}), ["live-feed", "discord", "tracker"])).rejects.toThrow("connection to db-host failed");
    expect(tracker.sinkNames).toHaveBeenCalledOnce();
    // Nothing is dropped quietly: no warning stands in for the failed lookup.
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("createSinkResolver push sinks (ADR 0015)", () => {
  const review = event({ subject: "pull_request", kind: "pull_request.review_requested", action: "review_requested", projectNodeId: null, repositoryNodeId: "R_1", nodeId: "PR_1" });

  it("adds the push runtime's push:<id> sinks when the base selects push, and fails closed on a lookup error", async () => {
    const store = await seeded();
    const sinkNames = vi.fn(async () => ["push:42"]);
    const r = createSinkResolver({ store, discord: false, chat: false, push: { sinkNames } });
    expect(await r.resolve(review, ["live-feed", "push"])).toEqual(["live-feed", "push:42"]);
    expect(await r.resolve(review, ["live-feed"])).toEqual(["live-feed"]);
    expect(await createSinkResolver({ store, discord: false, chat: false }).resolve(review, ["live-feed", "push"])).toEqual(["live-feed"]);
    sinkNames.mockRejectedValueOnce(new Error("db down"));
    await expect(r.resolve(review, ["live-feed", "push"])).rejects.toThrow("db down");
  });
});
