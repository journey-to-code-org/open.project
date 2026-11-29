import { MemoryStore, type AutomationRule } from "@open-project/store";
import { JobEventProcessor, type JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { disableCreatorWork, INSTALLATION_DELETED_REASON, INSTALLATION_SUSPENDED_REASON, installationLifecycle, SIGNED_OUT_REASON } from "./installations";

const rule = (p: Partial<AutomationRule> & Pick<AutomationRule, "id">): AutomationRule => ({
  owner: "acme",
  projectNodeId: "PVT_1",
  name: "Rule",
  enabled: true,
  definition: {},
  createdBy: 7,
  disabledReason: null,
  createdAt: 0,
  updatedAt: 0,
  ...p,
});

const installationEvent = (action: string, p: Partial<JobEvent> = {}): JobEvent => ({
  deliveryId: "d",
  kind: `installation.${action}`,
  subject: "installation",
  action,
  installationId: 42,
  owner: "acme",
  nodeId: null,
  projectNodeId: null,
  contentNodeId: null,
  repositoryNodeId: null,
  headSha: null,
  ...p,
});

async function seeded() {
  const store = new MemoryStore();
  await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "PVT_1", owner: "acme", installationId: 42, linkedBy: 7 });
  await store.setChatChannel({ id: "chat-1", platform: "slack", projectNodeId: "PVT_1", owner: "acme", installationId: 42, webhookUrlSealed: "v1:x", linkedBy: 7, createdAt: 0 });
  await store.saveRule(rule({ id: "r1" }));
  await store.saveRule(rule({ id: "r-other", owner: "other-org" }));
  return store;
}

describe("installationLifecycle", () => {
  it("a deleted installation clears installation ids and disables the owner's rules with a reason", async () => {
    const store = await seeded();
    await installationLifecycle(store, () => 1000)(installationEvent("deleted"));
    expect(await store.installationStatus(42)).toBe("deleted");
    expect((await store.getChannelProject("c1"))?.installationId).toBeNull();
    expect((await store.getChatChannel("chat-1"))?.installationId).toBeNull();
    expect(await store.getRule("r1")).toMatchObject({ enabled: false, disabledReason: INSTALLATION_DELETED_REASON, updatedAt: 1000 });
    expect(await store.getRule("r-other")).toMatchObject({ enabled: true, disabledReason: null });
  });

  it("a suspended installation does the same with its own reason, and unsuspend does not re-enable rules", async () => {
    const store = await seeded();
    const handle = installationLifecycle(store);
    await handle(installationEvent("suspend"));
    expect(await store.installationStatus(42)).toBe("suspended");
    expect((await store.getChannelProject("c1"))?.installationId).toBeNull();
    expect(await store.getRule("r1")).toMatchObject({ enabled: false, disabledReason: INSTALLATION_SUSPENDED_REASON });
    await handle(installationEvent("unsuspend"));
    expect(await store.installationStatus(42)).toBe("active");
    expect(await store.getRule("r1")).toMatchObject({ enabled: false });
  });

  it("created marks the installation active and changes no mapping; repository changes are ignored", async () => {
    const store = await seeded();
    const handle = installationLifecycle(store);
    await handle(installationEvent("created"));
    expect(await store.installationStatus(42)).toBe("active");
    expect((await store.getChannelProject("c1"))?.installationId).toBe(42);
    await handle(installationEvent("removed", { installationId: 43 }));
    expect(await store.installationStatus(43)).toBeNull();
  });

  it("runs from the webhook processor for a queued installation delivery, once", async () => {
    const store = await seeded();
    const processor = new JobEventProcessor({ enqueue: (i) => store.enqueueEvent(i) }, { warn: vi.fn(), error: vi.fn() }, { lifecycle: installationLifecycle(store) });
    const payload = { action: "deleted", installation: { id: 42, node_id: "I_INST", account: { login: "acme" } } };
    expect(await processor.process("installation", "inst-d1", payload)).toBe("queued");
    expect((await store.getChannelProject("c1"))?.installationId).toBeNull();
    // A redelivery of the same delivery is a duplicate and does not run the hook again.
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "PVT_1", owner: "acme", installationId: 42, linkedBy: 7 });
    expect(await processor.process("installation", "inst-d1", payload)).toBe("duplicate");
    expect((await store.getChannelProject("c1"))?.installationId).toBe(42);
  });
});

describe("disableCreatorWork", () => {
  it("disables only that person's enabled rules and schedules, with the reason", async () => {
    const store = await seeded();
    await store.saveRule(rule({ id: "r8", createdBy: 8 }));
    await store.upsertSchedule({ id: "s7", channelId: "c1", kind: "standup", localTime: "09:00", timezone: "UTC", createdBy: 7, enabled: true, nextRunAt: 5, lastRunAt: null });
    await store.upsertSchedule({ id: "s8", channelId: "c1", kind: "report", localTime: "09:00", timezone: "UTC", createdBy: 8, enabled: true, nextRunAt: 5, lastRunAt: null });
    expect(await disableCreatorWork(store, 7, SIGNED_OUT_REASON, () => 99)).toEqual({ rules: 2, schedules: 1 });
    expect(await store.getRule("r1")).toMatchObject({ enabled: false, disabledReason: SIGNED_OUT_REASON, updatedAt: 99 });
    expect(await store.getRule("r8")).toMatchObject({ enabled: true });
    const schedules = await store.schedulesForChannel("c1");
    expect(schedules.find((s) => s.id === "s7")).toMatchObject({ enabled: false, disabledReason: SIGNED_OUT_REASON, nextRunAt: 5 });
    expect(schedules.find((s) => s.id === "s8")).toMatchObject({ enabled: true });
    expect(await disableCreatorWork(store, 7, SIGNED_OUT_REASON)).toEqual({ rules: 0, schedules: 0 });
  });
});
