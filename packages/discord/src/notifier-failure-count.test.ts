// A send that Discord refuses counts one failure, and the count is written alone (R3-discord-notifier, review discord #5).
// The other flags are set by the reconcile check, so a titles change that lands while Discord answers must survive the count.
import type { ActingGateways } from "@open-project/core";
import type { ChannelFlags, Store } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { deliverToChannel, type NotifierDeps } from "./notifier";
import { fakeActing, issueItem } from "./test-support";

const event: JobEvent = {
  deliveryId: "delivery-1",
  kind: "projects_v2_item.edited",
  subject: "project_item",
  action: "edited",
  installationId: 99,
  owner: "o",
  nodeId: "PVTI_1",
  projectNodeId: "P1",
  contentNodeId: "I_1",
  repositoryNodeId: null,
  headSha: null,
};

/**
 * One Discord mapping and its flags, with the store calls a refused send makes. setChannelFlags replaces every flag, as
 * the real store does, so a write built from stale flags would revert a change made during the send.
 */
function fakeStore() {
  const flags: ChannelFlags = { titlesDisabled: false, failureCount: 0, ownerNoticePending: false };
  const store = {
    getChannelProject: vi.fn(async () => ({ channelId: "c1", guildId: "g1", projectId: "P1", owner: "o", installationId: 99, linkedBy: 7 })),
    getChannelFlags: vi.fn(async () => ({ ...flags })),
    setChannelFlags: vi.fn(async (f: ChannelFlags & { kind: "discord" | "chat"; id: string }) => {
      flags.titlesDisabled = f.titlesDisabled;
      flags.failureCount = f.failureCount;
      flags.ownerNoticePending = f.ownerNoticePending;
    }),
    setChannelFailureCount: vi.fn(async (_kind: "discord" | "chat", _id: string, failureCount: number) => {
      flags.failureCount = failureCount;
    }),
  };
  return { store, flags };
}

describe("a refused send writes its failure count alone", () => {
  it("keeps a titles change made while Discord answers, and writes the count through setChannelFailureCount", async () => {
    const { store, flags } = fakeStore();
    const gw = fakeActing({ item: issueItem("PVTI_1", "o/r", 4, "Write docs"), visibility: "PUBLIC" });
    const deps: NotifierDeps = {
      store: store as unknown as Store,
      forUser: vi.fn(async () => gw as unknown as ActingGateways),
      send: vi.fn(async () => {
        // The reconcile turns titles off while Discord is answering the send, and then Discord refuses it.
        flags.titlesDisabled = true;
        throw Object.assign(new Error("Missing Access"), { status: 403 });
      }),
      log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
      now: () => 1_000_000,
    };

    expect(await deliverToChannel(deps, "c1", event)).toBe("skipped");
    expect(store.setChannelFailureCount).toHaveBeenCalledWith("discord", "c1", 1);
    expect(store.setChannelFlags).not.toHaveBeenCalled();
    expect(flags).toEqual({ titlesDisabled: true, failureCount: 1, ownerNoticePending: false });
  });
});
