// registerDiscord: registers the 30-second schedules task and the mapping checker, and resolves discord:<channelId> sinks.
import { NotFoundError, type ActingGateways } from "@open-project/core";
import { MemoryStore } from "@open-project/store";
import type { MappingChecker, WorkerTask } from "@open-project/sync";
import { describe, expect, it, vi } from "vitest";
import { discordMappingChecker, registerDiscord } from "./wiring";

const NO_TOKENS = { accessToken: "t", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null };

/** A store whose two linking people (7 and 8) are known users: the store writes a notice only for a user it has. */
async function linkedStore(): Promise<MemoryStore> {
  const store = new MemoryStore();
  for (const githubId of [7, 8]) await store.upsertUser({ githubId, login: `linker-${githubId}`, tokens: NO_TOKENS });
  return store;
}

function setup(forUser: () => Promise<ActingGateways> = async () => ({}) as ActingGateways) {
  const store = new MemoryStore();
  const tasks: WorkerTask[] = [];
  const checkers: MappingChecker[] = [];
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const runtime = registerDiscord({
    store,
    forUser: vi.fn(forUser),
    send: vi.fn(async () => {}),
    log,
    registerTask: (t) => tasks.push(t),
    registerMappingChecker: (c) => checkers.push(c),
  });
  return { store, tasks, checkers, runtime, log };
}

describe("registerDiscord", () => {
  it("registers discord-schedules every 30 seconds and one discord mapping checker", () => {
    const { tasks, checkers } = setup();
    expect(tasks.map((t) => [t.name, t.everyMs])).toEqual([["discord-schedules", 30_000]]);
    expect(checkers.map((c) => c.kind)).toEqual(["discord"]);
  });

  it("resolves discord:<channelId> to a JobEventSink with that name, once per channel", () => {
    const { runtime } = setup();
    const sink = runtime.sinkFor("discord:123456789012345678");
    expect(sink?.name).toBe("discord:123456789012345678");
    expect(runtime.sinkFor("discord:123456789012345678")).toBe(sink);
  });

  it("returns null for other sinks and malformed channel ids", () => {
    const { runtime } = setup();
    expect(runtime.sinkFor("chat:abc")).toBeNull();
    expect(runtime.sinkFor("live-feed")).toBeNull();
    expect(runtime.sinkFor("discord:")).toBeNull();
    expect(runtime.sinkFor("discord:a b")).toBeNull();
  });
});

describe("discordMappingChecker", () => {
  it("flags a mapping whose linker can no longer read the project, and leaves readable ones alone", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P2", owner: "o", installationId: 1, linkedBy: 8 });
    // The titles-off transition is one store call; the linker's readable mapping gets no transition at all.
    const transition = vi.spyOn(store, "markChannelTitlesOff");
    const forUser = vi.fn(async (githubId: number) => ({
      projects: {
        getProjectOwner: async () => {
          if (githubId === 7) throw new NotFoundError("project");
          return "o";
        },
      },
    }) as unknown as ActingGateways);
    const log = { warn: vi.fn(), error: vi.fn() };
    await discordMappingChecker({ store, forUser, log }).check(0);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(transition).toHaveBeenCalledWith("discord", "c1");
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    expect(await store.getChannelFlags("discord", "c2")).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
  });

  it("does not flag on a transient error", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    const flags = vi.spyOn(store, "setChannelFlags");
    const forUser = vi.fn(async () => ({ projects: { getProjectOwner: async () => Promise.reject(new Error("502")) } }) as unknown as ActingGateways);
    await discordMappingChecker({ store, forUser, log: { warn: vi.fn(), error: vi.fn() } }).check(0);
    expect(flags).not.toHaveBeenCalled();
  });
});

describe("discordMappingChecker owner notices", () => {
  /** Linker 7 cannot read the project; linker 8 can. */
  function checkerFor(store: MemoryStore) {
    const forUser = vi.fn(
      async (githubId: number) =>
        ({
          projects: {
            getProjectOwner: async () => {
              if (githubId === 7) throw new NotFoundError("project");
              return "o";
            },
          },
        }) as unknown as ActingGateways,
    );
    return discordMappingChecker({ store, forUser, log: { warn: vi.fn(), error: vi.fn() } });
  }

  it("writes one discord-titles-off notice for the linker when the pending flag turns on, and none while it stays on", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    const checker = checkerFor(store);
    await checker.check(1000);
    expect(await store.ownerNoticesFor(7)).toEqual([expect.objectContaining({ kind: "discord-titles-off", subjectId: "c1", projectNodeId: "P1", createdAt: 1000 })]);
    await checker.check(2000);
    expect(await store.ownerNoticesFor(7)).toHaveLength(1);
  });

  it("writes no notice for a mapping whose linker can still read the project, and none for another person's notice", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P2", owner: "o", installationId: 1, linkedBy: 8 });
    await checkerFor(store).check(1000);
    expect(await store.ownerNoticesFor(8)).toEqual([]);
    expect(await store.ownerNoticesFor(7)).toHaveLength(1);
  });
});

describe("discordMappingChecker titles and access (the chat rule)", () => {
  /** Reads as each linker in `lost` fail with NotFound, because they cannot read the project. Mutate the set to change access. */
  function accessTo(lost: Set<number>) {
    return vi.fn(
      async (githubId: number) =>
        ({
          projects: {
            getProjectOwner: async () => {
              if (lost.has(githubId)) throw new NotFoundError("project");
              return "o";
            },
          },
        }) as unknown as ActingGateways,
    );
  }
  const quietLog = () => ({ warn: vi.fn(), error: vi.fn() });

  it("writes one notice when access is lost, none on the next reconcile, and clears both flags when access returns", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    const lost = new Set([7]);
    const checker = discordMappingChecker({ store, forUser: accessTo(lost), log: quietLog() });
    await checker.check(1000);
    await checker.check(2000);
    expect(await store.ownerNoticesFor(7)).toHaveLength(1);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    lost.clear();
    await checker.check(3000);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
    expect(await store.ownerNoticesFor(7)).toHaveLength(1);
  });

  it("keeps the failure count when titles go off and when they return", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await store.setChannelFlags({ kind: "discord", id: "c1", titlesDisabled: false, failureCount: 2, ownerNoticePending: false });
    const lost = new Set([7]);
    const checker = discordMappingChecker({ store, forUser: accessTo(lost), log: quietLog() });
    await checker.check(1000);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
    lost.clear();
    await checker.check(2000);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: false, failureCount: 2, ownerNoticePending: false });
  });

  it("does not bring a dismissed notice back while access stays lost", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    const checker = discordMappingChecker({ store, forUser: accessTo(new Set([7])), log: quietLog() });
    await checker.check(1000);
    // What the dismiss route does (me.ts): the pending flag goes, titles stay off, and the person's notices are cleared.
    await store.setChannelFlags({ kind: "discord", id: "c1", titlesDisabled: true, failureCount: 0, ownerNoticePending: false });
    await store.dismissOwnerNotices(7);
    await checker.check(2000);
    expect(await store.ownerNoticesFor(7)).toEqual([]);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: false });
  });

  it("two checks running at once for one lost-access mapping write one notice, and the regained path clears both flags (R5-discord-wiring)", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    const lost = new Set([7]);
    const checker = discordMappingChecker({ store, forUser: accessTo(lost), log: quietLog() });
    await Promise.all([checker.check(1000), checker.check(1000)]);
    expect(await store.ownerNoticesFor(7)).toHaveLength(1);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    lost.clear();
    await checker.check(2000);
    expect(await store.getChannelFlags("discord", "c1")).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
    expect(await store.ownerNoticesFor(7)).toHaveLength(1);
  });

  it("leaves another person's mapping alone while one linker loses and regains access", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P2", owner: "o", installationId: 1, linkedBy: 8 });
    const lost = new Set([7]);
    const checker = discordMappingChecker({ store, forUser: accessTo(lost), log: quietLog() });
    await checker.check(1000);
    lost.clear();
    await checker.check(2000);
    expect(await store.ownerNoticesFor(8)).toEqual([]);
    expect(await store.getChannelFlags("discord", "c2")).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
  });
});

describe("discordMappingChecker isolation (F8-isolate)", () => {
  it("a store error while writing one mapping's flags does not stop the check of the next mapping", async () => {
    const store = await linkedStore();
    await store.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await store.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P2", owner: "o", installationId: 1, linkedBy: 8 });
    const transition = store.markChannelTitlesOff.bind(store);
    vi.spyOn(store, "markChannelTitlesOff").mockImplementation(async (kind, id) => {
      if (id === "c1") throw new Error("store unavailable");
      return transition(kind, id);
    });
    // Both linkers are refused, so both mappings need their flags written.
    const forUser = vi.fn(
      async () =>
        ({
          projects: {
            getProjectOwner: async () => {
              throw new NotFoundError("project");
            },
          },
        }) as unknown as ActingGateways,
    );
    const log = { warn: vi.fn(), error: vi.fn() };

    await expect(discordMappingChecker({ store, forUser, log }).check(1000)).resolves.toBeUndefined();

    expect(await store.getChannelFlags("discord", "c2")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
    expect(log.warn).toHaveBeenCalledWith({ channelId: "c1", err: "Error" }, "discord mapping check failed; will retry next reconcile");
  });
});
