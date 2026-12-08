import { afterEach, describe, expect, it } from "vitest";
import { CalendarFeedLimitError, type AutomationRule, type ChatChannel, type DiscordSchedule, type OutboxEvent, type Store, type TrackerLink } from "./types";
import { hashSecret } from "./crypto";

/**
 * The contract every Store must satisfy (DESIGN.md 6.2 and 6.3). store.test.ts runs it against
 * MemoryStore; postgres.test.ts runs it against PostgresStore when TEST_DATABASE_URL is set.
 *
 * Time: tests take a base time from the real clock, because the Postgres store stamps some rows with
 * now() and prune compares them. Explicit `now` arguments are offsets from that base.
 */

export interface StoreHandle {
  store: Store;
  /** Runs after the store is closed (for example, to drop a test schema). */
  dispose?: () => Promise<void>;
}

const SECOND = 1_000;
const DAY = 86_400_000;
const LEASE = 60 * SECOND;

function event(over: Partial<OutboxEvent> = {}): OutboxEvent {
  return {
    deliveryId: "d1",
    kind: "project_item",
    subject: "project_item",
    action: "edited",
    installationId: 42,
    owner: "acme",
    nodeId: "PVTI_1",
    projectNodeId: "PVT_1",
    contentNodeId: "I_1",
    repositoryNodeId: "R_1",
    headSha: null,
    ...over,
  };
}

function schedule(over: Partial<DiscordSchedule> & Pick<DiscordSchedule, "id" | "channelId">): DiscordSchedule {
  return {
    kind: "standup",
    localTime: "09:30",
    timezone: "UTC",
    createdBy: 7,
    enabled: true,
    nextRunAt: Date.now(),
    lastRunAt: null,
    disabledReason: null,
    ...over,
  };
}

/** sessions and discord_links reference github_users, so a test creates the user first. */
async function addUser(s: Store, githubId: number): Promise<void> {
  await s.upsertUser({
    githubId,
    login: `user-${githubId}`,
    tokens: { accessToken: "ghu_test", accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function runStoreContract(label: string, open: () => Promise<StoreHandle>): void {
  const opened: StoreHandle[] = [];
  const openOne = async (): Promise<Store> => {
    const handle = await open();
    opened.push(handle);
    return handle.store;
  };

  afterEach(async () => {
    for (const h of opened.splice(0)) {
      await h.store.close();
      await h.dispose?.();
    }
  });

  describe(`${label} contract`, () => {
    describe("outbox", () => {
      it("enqueue is atomic: a duplicate delivery leaves no job rows", async () => {
        const s = await openOne();
        const T = Date.now();
        expect(await s.enqueueEvent({ deliveryId: "d1", eventName: "issues", event: event(), sinks: ["live-feed", "discord:c1"], now: T })).toBe(true);
        expect(await s.enqueueEvent({ deliveryId: "d1", eventName: "issues", event: event(), sinks: ["live-feed", "chat:x"], now: T })).toBe(false);

        const first = await s.claimJobs({ limit: 10, now: T, leaseMs: LEASE });
        expect(first.map((j) => j.sink).sort()).toEqual(["discord:c1", "live-feed"]);
        // Both jobs hold a lease now, so nothing is due before it ends.
        expect(await s.claimJobs({ limit: 10, now: T + 1, leaseMs: LEASE })).toEqual([]);
        // After the lease, the rows are reclaimed. The duplicate's chat:x job was never written.
        const reclaimed = await s.claimJobs({ limit: 10, now: T + 2 * LEASE, leaseMs: LEASE });
        expect(reclaimed.map((j) => j.sink).sort()).toEqual(["discord:c1", "live-feed"]);
      });

      it("a claimed event carries ids and kind only, and round-trips", async () => {
        const s = await openOne();
        const T = Date.now();
        const e = event({ headSha: "abc123" });
        await s.enqueueEvent({ deliveryId: "d1", eventName: "push", event: e, sinks: ["live-feed"], now: T });
        const [job] = await s.claimJobs({ limit: 1, now: T, leaseMs: LEASE });
        expect(job).toMatchObject({ sink: "live-feed", attempts: 1 });
        expect(job!.event).toEqual({ ...e, deliveryId: "d1" });
      });

      it("claimJobs respects the due time and the limit", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "d1", eventName: "push", event: event(), sinks: ["a", "b", "c"], now: T + 10 * SECOND });
        expect(await s.claimJobs({ limit: 5, now: T, leaseMs: LEASE })).toEqual([]);
        expect(await s.claimJobs({ limit: 2, now: T + 10 * SECOND, leaseMs: LEASE })).toHaveLength(2);
        expect(await s.claimJobs({ limit: 5, now: T + 10 * SECOND, leaseMs: LEASE })).toHaveLength(1);
      });

      it("completeJob removes a job from future claims", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "d1", eventName: "push", event: event(), sinks: ["live-feed"], now: T });
        const [job] = await s.claimJobs({ limit: 1, now: T, leaseMs: LEASE });
        await s.completeJob(job!.id);
        expect(await s.claimJobs({ limit: 10, now: T + 10 * LEASE, leaseMs: LEASE })).toEqual([]);
      });

      it("failJob with dead false retries at nextAttemptAt, and attempts grow", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "d1", eventName: "push", event: event(), sinks: ["live-feed"], now: T });
        const [first] = await s.claimJobs({ limit: 1, now: T, leaseMs: LEASE });
        expect(first!.attempts).toBe(1);
        await s.failJob(first!.id, { error: "boom", nextAttemptAt: T + 5 * SECOND, dead: false });
        expect(await s.claimJobs({ limit: 1, now: T + SECOND, leaseMs: LEASE })).toEqual([]);
        const [second] = await s.claimJobs({ limit: 1, now: T + 5 * SECOND, leaseMs: LEASE });
        expect(second).toMatchObject({ id: first!.id, attempts: 2 });
      });

      it("failJob with dead true takes the job out of claims for good", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "d1", eventName: "push", event: event(), sinks: ["live-feed"], now: T });
        const [job] = await s.claimJobs({ limit: 1, now: T, leaseMs: LEASE });
        await s.failJob(job!.id, { error: "gave up", nextAttemptAt: T, dead: true });
        expect(await s.claimJobs({ limit: 10, now: T + 365 * DAY, leaseMs: LEASE })).toEqual([]);
      });

      it("an expired lease is reclaimed with the next attempt count", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "d1", eventName: "push", event: event(), sinks: ["live-feed"], now: T });
        const [first] = await s.claimJobs({ limit: 1, now: T, leaseMs: SECOND });
        expect(await s.claimJobs({ limit: 1, now: T + 500, leaseMs: SECOND })).toEqual([]);
        const [again] = await s.claimJobs({ limit: 1, now: T + SECOND, leaseMs: SECOND });
        expect(again).toMatchObject({ id: first!.id, attempts: 2 });
      });

      // Replaces "markDelivery dedupes": markDelivery was removed, and an empty sink list is the ledger-only write.
      it("an enqueue with no sinks records the delivery once, and writes no jobs", async () => {
        const s = await openOne();
        const T = Date.now();
        expect(await s.enqueueEvent({ deliveryId: "m1", eventName: "star", event: event({ deliveryId: "m1" }), sinks: [], now: T })).toBe(true);
        expect(await s.enqueueEvent({ deliveryId: "m1", eventName: "star", event: event({ deliveryId: "m1" }), sinks: [], now: T })).toBe(false);
        expect(await s.claimJobs({ limit: 10, now: T + DAY, leaseMs: LEASE })).toEqual([]);
      });

      it("claimJobs can claim one sink only, or skip named sinks", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "d1", eventName: "pull_request", event: event(), sinks: ["live-feed", "workflow", "discord:c1"], now: T });
        const others = await s.claimJobs({ limit: 10, now: T, leaseMs: LEASE, excludeSinks: ["workflow"] });
        expect(others.map((j) => j.sink).sort()).toEqual(["discord:c1", "live-feed"]);
        expect(await s.claimJobs({ limit: 10, now: T, leaseMs: LEASE, sink: "live-feed" })).toEqual([]);
        const workflow = await s.claimJobs({ limit: 10, now: T, leaseMs: LEASE, sink: "workflow" });
        expect(workflow.map((j) => j.sink)).toEqual(["workflow"]);
        expect(await s.claimJobs({ limit: 10, now: T, leaseMs: LEASE })).toEqual([]);
      });
    });

    describe("secrets", () => {
      it("sessions round-trip and are removed on delete", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const sid = await s.createSession(7, DAY);
        expect(sid.length).toBeGreaterThanOrEqual(30);
        expect(await s.getSessionUser(sid)).toBe(7);
        expect(await s.getSessionUser(sid + "x")).toBeNull();
        await s.deleteSession(sid);
        expect(await s.getSessionUser(sid)).toBeNull();
      });

      it("sessions and link codes expire", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const sid = await s.createSession(7, 1);
        const code = await s.createLinkCode("discord-9", 1);
        await sleep(15);
        expect(await s.getSessionUser(sid)).toBeNull();
        expect(await s.consumeLinkCode(code)).toBeNull();
      });

      it("link codes are single use", async () => {
        const s = await openOne();
        const code = await s.createLinkCode("discord-1", DAY);
        expect(await s.consumeLinkCode(code)).toBe("discord-1");
        expect(await s.consumeLinkCode(code)).toBeNull();
      });
    });

    describe("discord", () => {
      it("unlinking removes the creator's project and repository mappings, disables their schedules, and keeps others", async () => {
        const s = await openOne();
        const T = Date.now();
        await addUser(s, 7);
        await s.linkDiscord("d9", 7);
        expect(await s.githubIdForDiscord("d9")).toBe(7);
        await s.setChannelProject({ channelId: "ch9", guildId: "g", projectId: "P9", owner: "acme", installationId: 42, linkedBy: 7 });
        await s.setChannelProject({ channelId: "ch8", guildId: "g", projectId: "P9", owner: "acme", installationId: 42, linkedBy: 8 });
        await s.setChannelRepo({ channelId: "ch9", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 });
        await s.setChannelRepo({ channelId: "ch9", repositoryFullName: "o/other", repositoryNodeId: "R_2", defaultCategoryId: null, linkedBy: 8 });
        await s.upsertSchedule(schedule({ id: "sch1", channelId: "ch9", createdBy: 7, nextRunAt: T + DAY }));
        await s.unlinkDiscord("d9");
        expect(await s.githubIdForDiscord("d9")).toBeNull();
        expect(await s.getChannelProject("ch9")).toBeNull();
        expect(await s.getChannelProject("ch8")).toMatchObject({ channelId: "ch8", projectId: "P9" });
        expect((await s.reposForChannel("ch9")).map((r) => r.repositoryFullName)).toEqual(["o/other"]);
        const [sch] = await s.schedulesForChannel("ch9");
        expect(sch).toMatchObject({ id: "sch1", enabled: false });
        expect(sch!.disabledReason).toMatch(/unlinked Discord/);
      });

      it("channel mappings are read back, and clearChannelProject removes one", async () => {
        const s = await openOne();
        await s.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 1 });
        await s.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "acme", installationId: null, linkedBy: 1 });
        expect((await s.channelsForProject("P1")).map((c) => c.channelId)).toEqual(["c1", "c2"]);
        await s.clearChannelProject("c1");
        expect(await s.getChannelProject("c1")).toBeNull();
        expect(await s.getChannelProject("c2")).toMatchObject({ channelId: "c2", projectId: "P1", installationId: null });
      });

      it("channel repos upsert, list in both directions, and remove", async () => {
        const s = await openOne();
        await s.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 });
        await s.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: "cat-2", linkedBy: 7 });
        await s.setChannelRepo({ channelId: "c1", repositoryFullName: "o/other", repositoryNodeId: "R_2", defaultCategoryId: null, linkedBy: 7 });
        expect(await s.reposForChannel("c1")).toEqual([
          { channelId: "c1", repositoryFullName: "o/other", repositoryNodeId: "R_2", defaultCategoryId: null, linkedBy: 7 },
          { channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: "cat-2", linkedBy: 7 },
        ]);
        expect(await s.channelsForRepo("R_1")).toEqual([
          { channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: "cat-2", linkedBy: 7 },
        ]);
        await s.removeChannelRepo("c1", "o/r");
        expect((await s.reposForChannel("c1")).map((r) => r.repositoryFullName)).toEqual(["o/other"]);
        expect(await s.channelsForRepo("R_1")).toEqual([]);
      });

      it("schedules are claimed once per due time and disabled ones are never claimed", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.upsertSchedule(schedule({ id: "a", channelId: "c2", nextRunAt: T + SECOND }));
        await s.upsertSchedule(schedule({ id: "b", channelId: "c2", nextRunAt: T + SECOND, enabled: false, disabledReason: "off" }));
        expect((await s.schedulesForChannel("c2")).map((x) => x.id)).toEqual(["a", "b"]);
        expect(await s.claimDueSchedules(T, 10)).toEqual([]);

        const claimed = await s.claimDueSchedules(T + SECOND, 10);
        expect(claimed.map((x) => x.id)).toEqual(["a"]);
        expect(claimed[0]!.nextRunAt).toBeGreaterThan(T + SECOND);
        expect(await s.claimDueSchedules(T + SECOND, 10)).toEqual([]);

        // The runner writes the real next run, which makes the schedule due again later.
        await s.upsertSchedule(schedule({ id: "a", channelId: "c2", nextRunAt: T + DAY, lastRunAt: T + SECOND }));
        expect((await s.schedulesForChannel("c2")).find((x) => x.id === "a")).toMatchObject({
          nextRunAt: T + DAY,
          lastRunAt: T + SECOND,
          enabled: true,
        });
        await s.deleteSchedule("b");
        expect((await s.schedulesForChannel("c2")).map((x) => x.id)).toEqual(["a"]);
      });

      it("unlinking removes the repository mappings the person linked, and keeps others", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await s.linkDiscord("d9", 7);
        await s.setChannelRepo({ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 });
        await s.setChannelRepo({ channelId: "c1", repositoryFullName: "o/other", repositoryNodeId: "R_2", defaultCategoryId: null, linkedBy: 8 });
        await s.unlinkDiscord("d9");
        expect((await s.reposForChannel("c1")).map((r) => r.repositoryFullName)).toEqual(["o/other"]);
        expect(await s.channelsForRepo("R_1")).toEqual([]);
      });

      it("finishScheduleRun applies only while the claim holds: not to deleted, disabled or rescheduled rows", async () => {
        const s = await openOne();
        const T = Date.now();
        for (const id of ["ok", "gone", "off", "moved"]) await s.upsertSchedule(schedule({ id, channelId: "cf", nextRunAt: T }));
        const claimed = await s.claimDueSchedules(T, 10);
        const lease = claimed[0]!.nextRunAt;
        await s.deleteSchedule("gone");
        await s.upsertSchedule(schedule({ id: "off", channelId: "cf", nextRunAt: lease, enabled: false, disabledReason: "unlinked" }));
        await s.upsertSchedule(schedule({ id: "moved", channelId: "cf", nextRunAt: T + 2 * DAY, localTime: "10:00" }));

        expect(await s.finishScheduleRun("ok", lease, { nextRunAt: T + DAY, lastRunAt: T })).toBe(true);
        expect(await s.finishScheduleRun("gone", lease, { nextRunAt: T + DAY, lastRunAt: T })).toBe(false);
        expect(await s.finishScheduleRun("off", lease, { nextRunAt: T + DAY, lastRunAt: T })).toBe(false);
        expect(await s.finishScheduleRun("moved", lease, { nextRunAt: T + DAY, lastRunAt: T })).toBe(false);

        const rows = new Map((await s.schedulesForChannel("cf")).map((x) => [x.id, x]));
        expect(rows.has("gone")).toBe(false);
        expect(rows.get("ok")).toMatchObject({ enabled: true, nextRunAt: T + DAY, lastRunAt: T });
        expect(rows.get("off")).toMatchObject({ enabled: false, disabledReason: "unlinked" });
        expect(rows.get("moved")).toMatchObject({ enabled: true, nextRunAt: T + 2 * DAY, localTime: "10:00" });

        await s.upsertSchedule(schedule({ id: "d", channelId: "cf", nextRunAt: T }));
        const [d] = (await s.claimDueSchedules(T, 10)).filter((x) => x.id === "d");
        expect(await s.finishScheduleRun("d", d!.nextRunAt, { nextRunAt: T + DAY, disabledReason: "unmapped" })).toBe(true);
        expect((await s.schedulesForChannel("cf")).find((x) => x.id === "d")).toMatchObject({ enabled: false, disabledReason: "unmapped", lastRunAt: null });
      });

      it("schedulesForCreator lists only that person's schedules", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.upsertSchedule(schedule({ id: "s7a", channelId: "c1", createdBy: 7, nextRunAt: T + DAY }));
        await s.upsertSchedule(schedule({ id: "s7b", channelId: "c2", createdBy: 7, nextRunAt: T + DAY }));
        await s.upsertSchedule(schedule({ id: "s8", channelId: "c1", createdBy: 8, nextRunAt: T + DAY }));
        expect((await s.schedulesForCreator(7)).map((x) => x.id)).toEqual(["s7a", "s7b"]);
        expect(await s.schedulesForCreator(9)).toEqual([]);
      });

      it("channel flags read back for Discord and chat, default when unset, and are null for no mapping", async () => {
        const s = await openOne();
        await s.setChannelProject({ channelId: "chf", guildId: "g", projectId: "P1", owner: "acme", installationId: null, linkedBy: 3 });
        await s.setChatChannel(chat({ id: "chat-f", projectNodeId: "P1" }));
        expect(await s.getChannelFlags("discord", "chf")).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: false });
        await s.setChannelFlags({ kind: "discord", id: "chf", titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
        await s.setChannelFlags({ kind: "chat", id: "chat-f", titlesDisabled: false, failureCount: 1, ownerNoticePending: false });
        expect(await s.getChannelFlags("discord", "chf")).toEqual({ titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
        expect(await s.getChannelFlags("chat", "chat-f")).toEqual({ titlesDisabled: false, failureCount: 1, ownerNoticePending: false });
        expect(await s.getChannelFlags("discord", "chat-f")).toBeNull();
        expect(await s.getChannelFlags("chat", "missing")).toBeNull();
      });

      it("setChannelFailureCount changes only the failure count, and a mapping that does not exist is a no-op", async () => {
        const s = await openOne();
        await s.setChannelProject({ channelId: "chc", guildId: "g", projectId: "P1", owner: "acme", installationId: null, linkedBy: 3 });
        await s.setChatChannel(chat({ id: "chat-c", projectNodeId: "P1" }));
        await s.setChannelFlags({ kind: "discord", id: "chc", titlesDisabled: true, failureCount: 1, ownerNoticePending: true });
        await s.setChannelFailureCount("discord", "chc", 4);
        expect(await s.getChannelFlags("discord", "chc")).toEqual({ titlesDisabled: true, failureCount: 4, ownerNoticePending: true });
        // A chat mapping with no flags written yet reads the defaults, and then only its count changes.
        await s.setChannelFailureCount("chat", "chat-c", 2);
        expect(await s.getChannelFlags("chat", "chat-c")).toEqual({ titlesDisabled: false, failureCount: 2, ownerNoticePending: false });
        // A mapping that does not exist is a no-op, and a chat id is not a Discord channel.
        await expect(s.setChannelFailureCount("discord", "missing", 9)).resolves.toBeUndefined();
        await s.setChannelFailureCount("discord", "chat-c", 7);
        expect(await s.getChannelFlags("discord", "missing")).toBeNull();
        expect(await s.getChannelFlags("discord", "chat-c")).toBeNull();
        expect(await s.getChannelFlags("chat", "chat-c")).toEqual({ titlesDisabled: false, failureCount: 2, ownerNoticePending: false });
      });

      it("markChannelTitlesOff turns titles off and marks the owner notice pending once, and a missing mapping is false", async () => {
        const s = await openOne();
        await s.setChannelProject({ channelId: "mt-1", guildId: "g", projectId: "P1", owner: "acme", installationId: null, linkedBy: 3 });
        await s.setChatChannel(chat({ id: "mt-chat", projectNodeId: "P1" }));
        await s.setChannelFailureCount("discord", "mt-1", 2);
        expect(await s.markChannelTitlesOff("discord", "mt-1")).toBe(true);
        // The failure count is kept: only the two flags this call owns change.
        expect(await s.getChannelFlags("discord", "mt-1")).toEqual({ titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
        // Titles are off already, so a second call changes nothing and says so.
        expect(await s.markChannelTitlesOff("discord", "mt-1")).toBe(false);
        expect(await s.getChannelFlags("discord", "mt-1")).toEqual({ titlesDisabled: true, failureCount: 2, ownerNoticePending: true });
        // The chat mapping has its own flags.
        expect(await s.markChannelTitlesOff("chat", "mt-chat")).toBe(true);
        expect(await s.getChannelFlags("chat", "mt-chat")).toEqual({ titlesDisabled: true, failureCount: 0, ownerNoticePending: true });
        // A missing mapping is false, and a chat id is not a Discord channel.
        expect(await s.markChannelTitlesOff("discord", "missing")).toBe(false);
        expect(await s.markChannelTitlesOff("discord", "mt-chat")).toBe(false);
        expect(await s.getChannelFlags("discord", "missing")).toBeNull();
      });

      it("setChannelOwnerNoticePending writes only the pending flag, and a missing mapping is a no-op", async () => {
        const s = await openOne();
        await s.setChannelProject({ channelId: "on-1", guildId: "g", projectId: "P1", owner: "acme", installationId: null, linkedBy: 3 });
        await s.setChatChannel(chat({ id: "on-chat", projectNodeId: "P1" }));
        await s.setChannelFlags({ kind: "discord", id: "on-1", titlesDisabled: true, failureCount: 4, ownerNoticePending: false });
        await s.setChannelOwnerNoticePending("discord", "on-1", true);
        expect(await s.getChannelFlags("discord", "on-1")).toEqual({ titlesDisabled: true, failureCount: 4, ownerNoticePending: true });
        await s.setChannelOwnerNoticePending("discord", "on-1", false);
        expect(await s.getChannelFlags("discord", "on-1")).toEqual({ titlesDisabled: true, failureCount: 4, ownerNoticePending: false });
        await s.setChannelOwnerNoticePending("chat", "on-chat", true);
        expect(await s.getChannelFlags("chat", "on-chat")).toEqual({ titlesDisabled: false, failureCount: 0, ownerNoticePending: true });
        // A missing mapping is a no-op.
        await expect(s.setChannelOwnerNoticePending("discord", "missing", true)).resolves.toBeUndefined();
        expect(await s.getChannelFlags("discord", "missing")).toBeNull();
      });

      it("listAllMappings lists Discord and chat mappings", async () => {
        const s = await openOne();
        await s.setChannelProject({ channelId: "ch1", guildId: "g", projectId: "P1", owner: "acme", installationId: 1, linkedBy: 3 });
        await s.setChatChannel(chat({ id: "chat-1", projectNodeId: "P1", linkedBy: 4 }));
        expect(await s.listAllMappings()).toEqual(
          expect.arrayContaining([
            { kind: "discord", id: "ch1", projectNodeId: "P1", linkedBy: 3 },
            { kind: "chat", id: "chat-1", projectNodeId: "P1", linkedBy: 4 },
          ]),
        );
      });
    });

    describe("discussions and chat", () => {
      it("discussion-issue links are idempotent for the same pair and refuse a different issue", async () => {
        const s = await openOne();
        await s.linkDiscussionIssue("D_1", "I_9", 7);
        await s.linkDiscussionIssue("D_1", "I_9", 7);
        expect(await s.issueForDiscussion("D_1")).toEqual({ issueId: "I_9", linkedBy: 7 });
        expect(await s.discussionForIssue("I_9")).toEqual({ discussionId: "D_1" });
        await expect(s.linkDiscussionIssue("D_1", "I_10", 7)).rejects.toThrow();
        await expect(s.linkDiscussionIssue("D_2", "I_9", 7)).rejects.toThrow();
        expect(await s.issueForDiscussion("D_1")).toEqual({ issueId: "I_9", linkedBy: 7 });
        expect(await s.discussionForIssue("I_10")).toBeNull();
        expect(await s.issueForDiscussion("D_2")).toBeNull();
      });

      it("chat channels keep the sealed URL as given, and can be removed", async () => {
        const s = await openOne();
        const c = chat({ id: "chat-1", projectNodeId: "PVT_1", installationId: 42, webhookUrlSealed: "v1:SEALED", createdAt: Date.now() });
        await s.setChatChannel(c);
        expect(await s.getChatChannel("chat-1")).toEqual(c);
        expect((await s.chatChannelsForProject("PVT_1")).map((x) => x.id)).toEqual(["chat-1"]);
        await s.deleteChatChannel("chat-1");
        expect(await s.getChatChannel("chat-1")).toBeNull();
      });
    });

    describe("automation, installations and watermarks", () => {
      it("rules round-trip, and runs are counted, listed and removed with their rule", async () => {
        const s = await openOne();
        const T = Date.now();
        const rule: AutomationRule = {
          id: "r1",
          owner: "acme",
          projectNodeId: "PVT_1",
          name: "Done on merge",
          enabled: true,
          definition: { trigger: "pull_request.closed", set: { status: "Done" } },
          createdBy: 7,
          disabledReason: null,
          createdAt: T,
          updatedAt: T,
        };
        await s.saveRule(rule);
        expect(await s.getRule("r1")).toEqual(rule);
        expect((await s.rulesForProject("PVT_1")).map((r) => r.id)).toEqual(["r1"]);
        expect((await s.rulesForOwner("acme")).map((r) => r.id)).toEqual(["r1"]);
        expect((await s.rulesForCreator(7)).map((r) => r.id)).toEqual(["r1"]);
        expect(await s.rulesForCreator(8)).toEqual([]);

        await s.recordRun({ ruleId: "r1", deliveryId: "d1", nodeId: "PR_1", status: "ok", error: null, now: T });
        await s.recordRun({ ruleId: "r1", deliveryId: "d2", nodeId: "PR_2", status: "skipped_loop", error: null, now: T + SECOND });
        expect(await s.countRunsSince("r1", T)).toBe(2);
        expect(await s.countRunsSince("r1", T + 1)).toBe(1);
        expect(await s.hasRecentRunForNode("r1", "PR_1", T)).toBe(true);
        expect(await s.hasRecentRunForNode("r1", "PR_1", T + 1)).toBe(false);
        const runs = await s.listRuns("r1", 10);
        expect(runs.map((r) => r.deliveryId)).toEqual(["d2", "d1"]);
        expect(runs[0]).toMatchObject({ ruleId: "r1", status: "skipped_loop", createdAt: T + SECOND });

        // A failed run wrote nothing to loop on, so the loop guard does not count it and a retry may run.
        await s.recordRun({ ruleId: "r1", deliveryId: "d3", nodeId: "PR_3", status: "failed", error: "HTTP 502", now: T + 2 * SECOND });
        expect(await s.hasRecentRunForNode("r1", "PR_3", T)).toBe(false);
        expect(await s.countRunsSince("r1", T)).toBe(3);

        await s.deleteRule("r1");
        expect(await s.getRule("r1")).toBeNull();
        expect(await s.listRuns("r1", 10)).toEqual([]);
      });

      it("installation status changes, and clearing removes installation ids from mappings", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.upsertInstallation({ installationId: 42, accountLogin: "acme", status: "active", now: T });
        expect(await s.installationStatus(42)).toBe("active");
        await s.upsertInstallation({ installationId: 42, accountLogin: "acme", status: "suspended", now: T + 1 });
        expect(await s.installationStatus(42)).toBe("suspended");
        expect(await s.installationStatus(99)).toBeNull();

        await s.setChannelProject({ channelId: "ch42", guildId: "g", projectId: "P42", owner: "acme", installationId: 42, linkedBy: 7 });
        await s.setChatChannel(chat({ id: "chat-42", projectNodeId: "P42", installationId: 42 }));
        await s.clearInstallation(42);
        expect((await s.getChannelProject("ch42"))?.installationId).toBeNull();
        expect((await s.getChatChannel("chat-42"))?.installationId).toBeNull();
      });

      it("watermarks keep the cursor and the reconcile time", async () => {
        const s = await openOne();
        const T = Date.now();
        expect(await s.getWatermark("reconcile")).toBeNull();
        await s.setWatermark("reconcile", "cur-1", T);
        expect(await s.getWatermark("reconcile")).toEqual({ cursor: "cur-1", reconciledAt: T });
        await s.setWatermark("reconcile", null, T + 5);
        expect(await s.getWatermark("reconcile")).toEqual({ cursor: null, reconciledAt: T + 5 });
      });
    });

    describe("prune", () => {
      it("removes finished jobs, then unreferenced deliveries, then expired secrets and old runs", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "done-1", eventName: "push", event: event({ deliveryId: "done-1" }), sinks: ["live-feed"], now: T });
        const [done] = await s.claimJobs({ limit: 1, now: T, leaseMs: LEASE });
        await s.completeJob(done!.id);
        await s.enqueueEvent({ deliveryId: "pending-1", eventName: "push", event: event({ deliveryId: "pending-1" }), sinks: ["live-feed"], now: T });
        await s.enqueueEvent({ deliveryId: "plain-1", eventName: "star", event: event({ deliveryId: "plain-1" }), sinks: [], now: T });
        await addUser(s, 7);
        await s.createSession(7, 1);
        await s.createLinkCode("discord-1", 1);
        await s.saveRule(rule({ id: "r1", createdAt: T, updatedAt: T }));
        await s.recordRun({ ruleId: "r1", deliveryId: "d1", nodeId: "PR_1", status: "ok", error: null, now: T });
        await sleep(15);

        const counts = await s.prune({ now: T + 60 * DAY, deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
        expect(counts).toEqual({ doneJobs: 1, deadJobs: 0, deliveries: 2, sessions: 1, linkCodes: 1, runs: 1, trackerPending: 0, trackerLinkCodes: 0 });

        // The pending job survived, and its delivery is still a duplicate.
        const [pending] = await s.claimJobs({ limit: 10, now: T, leaseMs: LEASE });
        expect(pending!.event.deliveryId).toBe("pending-1");
        expect(await s.enqueueEvent({ deliveryId: "pending-1", eventName: "push", event: event({ deliveryId: "pending-1" }), sinks: ["live-feed"], now: T })).toBe(false);
        // A pruned delivery is accepted again, as a redelivery after retention would be.
        expect(await s.enqueueEvent({ deliveryId: "done-1", eventName: "push", event: event({ deliveryId: "done-1" }), sinks: [], now: T + 60 * DAY })).toBe(true);
      });

      it("removes dead jobs after deadJobDays", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "dead-1", eventName: "push", event: event({ deliveryId: "dead-1" }), sinks: ["live-feed"], now: T });
        const [job] = await s.claimJobs({ limit: 1, now: T, leaseMs: LEASE });
        await s.failJob(job!.id, { error: "gave up", nextAttemptAt: T, dead: true });
        const early = await s.prune({ now: T + 10 * DAY, deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
        expect(early.deadJobs).toBe(0);
        const late = await s.prune({ now: T + 40 * DAY, deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
        expect(late).toMatchObject({ deadJobs: 1, deliveries: 1 });
      });

      it("keeps a dead job for deadJobDays even after its delivery's own retention has passed", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.enqueueEvent({ deliveryId: "dead-2", eventName: "push", event: event({ deliveryId: "dead-2" }), sinks: ["live-feed"], now: T });
        const [job] = await s.claimJobs({ limit: 1, now: T, leaseMs: LEASE });
        await s.failJob(job!.id, { error: "gave up", nextAttemptAt: T, dead: true });
        // Day 20: past deliveryDays (14), inside deadJobDays (30). The cascade must not take the dead job.
        const mid = await s.prune({ now: T + 20 * DAY, deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
        expect(mid).toMatchObject({ deadJobs: 0, deliveries: 0 });
        expect(await s.enqueueEvent({ deliveryId: "dead-2", eventName: "push", event: event({ deliveryId: "dead-2" }), sinks: [], now: T })).toBe(false);
        const late = await s.prune({ now: T + 40 * DAY, deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
        expect(late).toMatchObject({ deadJobs: 1, deliveries: 1 });
      });
    });

    describe("tracker links, pending creations, accounts and link codes (ADR 0012)", () => {
      it("createTrackerLink refuses a second link for the same id or the same external ticket, and reads back every field", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        const link = trackerLink({ id: "link-1", externalId: "10001", createdAt: T });
        expect(await s.createTrackerLink(link)).toBe(true);
        expect(await s.createTrackerLink(trackerLink({ id: "link-2", externalId: "10001", createdAt: T }))).toBe(false);
        expect(await s.createTrackerLink(trackerLink({ id: "link-1", externalId: "10002", createdAt: T }))).toBe(false);
        // A link created without lastCategory, allowPublic or routeKey reads back null, false and null (ADR 0012, D55).
        expect(await s.getTrackerLink("link-1")).toEqual({ ...link, lastCategory: null, allowPublic: false, routeKey: null });
        expect(await s.getTrackerLinkForExternal("jira", "10001")).toEqual({ ...link, lastCategory: null, allowPublic: false, routeKey: null });
        expect(await s.getTrackerLinkForExternal("linear", "10001")).toBeNull();
        expect(await s.getTrackerLink("missing")).toBeNull();
      });

      it("trackerLinksForNodes matches by item node id and by content node id", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        await s.createTrackerLink(trackerLink({ id: "by-item", externalId: "1", itemNodeId: "PVTI_9", contentNodeId: "I_9", createdAt: T }));
        await s.createTrackerLink(trackerLink({ id: "by-content", externalId: "2", itemNodeId: null, contentNodeId: "I_8", createdAt: T + 1 }));
        await s.createTrackerLink(trackerLink({ id: "other", externalId: "3", itemNodeId: "PVTI_7", contentNodeId: "I_7", createdAt: T + 2 }));
        const idsFor = async (nodes: string[]) => (await s.trackerLinksForNodes(nodes)).map((l) => l.id);
        expect(await idsFor(["PVTI_9"])).toEqual(["by-item"]);
        expect(await idsFor(["I_8"])).toEqual(["by-content"]);
        expect(await idsFor(["I_8", "PVTI_9", "nope"])).toEqual(["by-item", "by-content"]);
        expect(await idsFor(["unrelated"])).toEqual([]);
        expect(await idsFor(["", ""])).toEqual([]);
        expect(await s.trackerLinksForNodes([])).toEqual([]);
      });

      it("trackerLinksForProject returns the project's links only, and deleteTrackerLink removes one", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        const p1 = trackerLink({ id: "p1", externalId: "11", projectNodeId: "PVT_1", createdAt: T });
        const p2 = trackerLink({ id: "p2", externalId: "12", projectNodeId: "PVT_2", createdAt: T + 1 });
        const p3 = trackerLink({
          id: "p3",
          externalId: "13",
          projectNodeId: "PVT_1",
          createdAt: T + 2,
          githubKind: "draft",
          repository: null,
          itemNodeId: "PVTI_3",
          contentNodeId: "DI_3",
          syncStatus: false,
        });
        for (const l of [p1, p2, p3]) expect(await s.createTrackerLink(l)).toBe(true);
        expect((await s.trackerLinksForProject("PVT_1")).map((l) => l.id)).toEqual(["p1", "p3"]);
        expect(await s.getTrackerLink("p3")).toEqual({ ...p3, lastCategory: null, allowPublic: false, routeKey: null });
        await s.deleteTrackerLink("p1");
        await s.deleteTrackerLink("missing");
        expect((await s.trackerLinksForProject("PVT_1")).map((l) => l.id)).toEqual(["p3"]);
        expect(await s.getTrackerLink("p1")).toBeNull();
        expect(await s.trackerLinksForProject("PVT_2")).toEqual([{ ...p2, lastCategory: null, allowPublic: false, routeKey: null }]);
      });

      it("allowPublic and routeKey read back through every read, and a link without them reads false and null", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        const routeKey = "jira|PHQ|issue|acme/widgets|";
        await s.createTrackerLink(trackerLink({ id: "route-1", externalId: "70", itemNodeId: "PVTI_70", contentNodeId: "I_70", allowPublic: true, routeKey, createdAt: T }));
        await s.createTrackerLink(trackerLink({ id: "route-2", externalId: "71", itemNodeId: "PVTI_71", contentNodeId: "I_71", createdAt: T + 1 }));
        expect(await s.getTrackerLink("route-1")).toMatchObject({ allowPublic: true, routeKey });
        expect(await s.getTrackerLinkForExternal("jira", "70")).toMatchObject({ allowPublic: true, routeKey });
        expect(await s.getTrackerLink("route-2")).toMatchObject({ allowPublic: false, routeKey: null });
        expect((await s.trackerLinksForNodes(["PVTI_70", "PVTI_71"])).map((l) => [l.id, l.allowPublic, l.routeKey])).toEqual([
          ["route-1", true, routeKey],
          ["route-2", false, null],
        ]);
        expect((await s.trackerLinksForProject("PVT_1")).map((l) => [l.id, l.allowPublic, l.routeKey])).toEqual([
          ["route-1", true, routeKey],
          ["route-2", false, null],
        ]);
      });

      it("addTrackerPending upserts on (provider, external id); listTrackerPending reads without removing", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.addTrackerPending({ provider: "jira", externalId: "20", accountId: "acc-9", now: T });
        // The upsert moves the ticket to acc-1, so acc-9 no longer sees it.
        await s.addTrackerPending({ provider: "jira", externalId: "20", accountId: "acc-1", now: T + 1 });
        await s.addTrackerPending({ provider: "jira", externalId: "21", accountId: "acc-1", now: T + 2 });
        await s.addTrackerPending({ provider: "jira", externalId: "30", accountId: "acc-2", now: T + 3 });
        await s.addTrackerPending({ provider: "linear", externalId: "40", accountId: "acc-1", now: T + 4 });
        expect(await s.listTrackerPending("jira", "acc-9")).toEqual([]);
        // Reading does not remove: the same ids come back, in creation order, on every read.
        expect(await s.listTrackerPending("jira", "acc-1")).toEqual(["20", "21"]);
        expect(await s.listTrackerPending("jira", "acc-1")).toEqual(["20", "21"]);
        // Another account and another provider are unaffected.
        expect(await s.listTrackerPending("jira", "acc-2")).toEqual(["30"]);
        expect(await s.listTrackerPending("linear", "acc-1")).toEqual(["40"]);
      });

      it("removeTrackerPending removes one waiting ticket, is idempotent, and trackerPendingExists reflects both", async () => {
        const s = await openOne();
        const T = Date.now();
        await s.addTrackerPending({ provider: "jira", externalId: "20", accountId: "acc-1", now: T });
        await s.addTrackerPending({ provider: "jira", externalId: "21", accountId: "acc-1", now: T + 1 });
        expect(await s.trackerPendingExists("jira", "20")).toBe(true);
        expect(await s.trackerPendingExists("jira", "missing")).toBe(false);
        await s.removeTrackerPending("jira", "20");
        expect(await s.trackerPendingExists("jira", "20")).toBe(false);
        expect(await s.listTrackerPending("jira", "acc-1")).toEqual(["21"]);
        // A second removal, and a row that never existed, are not errors.
        await expect(s.removeTrackerPending("jira", "20")).resolves.toBeUndefined();
        await expect(s.removeTrackerPending("jira", "never-added")).resolves.toBeUndefined();
        expect(await s.listTrackerPending("jira", "acc-1")).toEqual(["21"]);
        // The same external id under another provider leaves the jira row alone.
        await s.removeTrackerPending("linear", "21");
        expect(await s.trackerPendingExists("jira", "21")).toBe(true);
      });

      it("setTrackerAccount is conditional: the same GitHub user again is true, and another user is refused with the first link standing", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        const T = Date.now();
        expect(await s.setTrackerAccount({ provider: "jira", externalAccountId: "jira-1", githubId: 7, linkedAt: T })).toBe(true);
        expect(await s.setTrackerAccount({ provider: "jira", externalAccountId: "jira-1", githubId: 7, linkedAt: T + 1 })).toBe(true);
        // A link is never re-pointed (rule c): the second user is refused and nothing is written.
        expect(await s.setTrackerAccount({ provider: "jira", externalAccountId: "jira-1", githubId: 8, linkedAt: T + 2 })).toBe(false);
        expect(await s.getTrackerAccount("jira", "jira-1")).toEqual({ provider: "jira", externalAccountId: "jira-1", githubId: 7, linkedAt: T });
        expect(await s.getTrackerAccount("jira", "missing")).toBeNull();
        expect(await s.getTrackerAccount("linear", "jira-1")).toBeNull();
        expect(await s.trackerAccountsForGithubId(8)).toEqual([]);
      });

      it("deleteTrackerAccountsFor touches one user and one provider", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        const T = Date.now();
        expect(await s.setTrackerAccount({ provider: "jira", externalAccountId: "jira-1", githubId: 8, linkedAt: T })).toBe(true);
        expect(await s.setTrackerAccount({ provider: "linear", externalAccountId: "lin-1", githubId: 8, linkedAt: T + 2 })).toBe(true);
        expect(await s.setTrackerAccount({ provider: "jira", externalAccountId: "jira-2", githubId: 8, linkedAt: T + 3 })).toBe(true);
        expect(await s.setTrackerAccount({ provider: "jira", externalAccountId: "jira-3", githubId: 7, linkedAt: T + 4 })).toBe(true);
        expect((await s.trackerAccountsForGithubId(8)).map((a) => `${a.provider}:${a.externalAccountId}`)).toEqual([
          "jira:jira-1",
          "jira:jira-2",
          "linear:lin-1",
        ]);
        expect(await s.deleteTrackerAccountsFor(8, "jira")).toBe(2);
        expect(await s.deleteTrackerAccountsFor(8, "jira")).toBe(0);
        expect((await s.trackerAccountsForGithubId(8)).map((a) => a.externalAccountId)).toEqual(["lin-1"]);
        expect((await s.trackerAccountsForGithubId(7)).map((a) => a.externalAccountId)).toEqual(["jira-3"]);
      });

      it("tracker link codes peek without consuming, consume once, and a ttl of 0 is dead", async () => {
        const s = await openOne();
        const info = { provider: "jira" as const, externalAccountId: "jira-1", displayName: "Test Person" };
        const code = await s.createTrackerLinkCode(info, 60 * SECOND);
        expect(await s.peekTrackerLinkCode(code)).toEqual(info);
        expect(await s.peekTrackerLinkCode(code)).toEqual(info);
        expect(await s.consumeTrackerLinkCode(code)).toEqual(info);
        expect(await s.consumeTrackerLinkCode(code)).toBeNull();
        expect(await s.peekTrackerLinkCode(code)).toBeNull();

        const dead = await s.createTrackerLinkCode(info, 0);
        expect(await s.peekTrackerLinkCode(dead)).toBeNull();
        expect(await s.consumeTrackerLinkCode(dead)).toBeNull();
        expect(await s.peekTrackerLinkCode("nope")).toBeNull();
      });

      it("prune reports tracker pending rows and link codes, and drops pending rows past trackerPendingDays", async () => {
        const s = await openOne();
        const T = Date.now();
        const opts = { deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 };
        // Counts can be zero when nothing is stored.
        expect(await s.prune({ now: T, ...opts })).toMatchObject({ trackerPending: 0, trackerLinkCodes: 0 });

        await s.addTrackerPending({ provider: "jira", externalId: "50", accountId: "acc-p", now: T });
        await s.createTrackerLinkCode({ provider: "jira", externalAccountId: "acc-p", displayName: "Test Person" }, 1);
        // Inside the default seven days the pending row stays, and the link code is past its expiry.
        expect(await s.prune({ now: T + DAY, ...opts })).toMatchObject({ trackerPending: 0, trackerLinkCodes: 1 });
        // With a zero window the pending row is already older than allowed.
        expect(await s.prune({ now: T + DAY, ...opts, trackerPendingDays: 0 })).toMatchObject({ trackerPending: 1, trackerLinkCodes: 0 });
        expect(await s.listTrackerPending("jira", "acc-p")).toEqual([]);
      });

      it("releaseTrackerReservation deletes only an unfilled reservation made at the given time", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        const reservation = { githubKind: "draft" as const, repository: null, contentNodeId: null, itemNodeId: null, projectNodeId: null };
        await s.createTrackerLink(trackerLink({ id: "rel-1", externalId: "100", createdAt: T, ...reservation }));
        // A reservation made at another time belongs to another attempt, so it stays.
        expect(await s.releaseTrackerReservation("rel-1", T + 1)).toBe(false);
        expect(await s.getTrackerLink("rel-1")).not.toBeNull();
        // The reservation made at T is released once; a second release finds nothing.
        expect(await s.releaseTrackerReservation("rel-1", T)).toBe(true);
        expect(await s.getTrackerLink("rel-1")).toBeNull();
        expect(await s.releaseTrackerReservation("rel-1", T)).toBe(false);
        // A filled link, one whose content id is set, is never released.
        await s.createTrackerLink(trackerLink({ id: "rel-2", externalId: "101", createdAt: T, ...reservation }));
        await s.setTrackerLinkTargets("rel-2", { contentNodeId: "DI_101", itemNodeId: null, projectNodeId: null });
        expect(await s.releaseTrackerReservation("rel-2", T)).toBe(false);
        expect(await s.getTrackerLink("rel-2")).toMatchObject({ contentNodeId: "DI_101" });
      });

      it("a tracker link, a tracker account and an owner notice are refused for a GitHub user the store does not know", async () => {
        const s = await openOne();
        const T = Date.now();
        // No upsertUser for 404. Each write is refused, as the foreign keys refuse it in Postgres, and nothing is stored.
        await expect(s.createTrackerLink(trackerLink({ id: "fk-1", externalId: "404", createdBy: 404, createdAt: T }))).rejects.toThrow();
        expect(await s.getTrackerLink("fk-1")).toBeNull();
        await expect(s.setTrackerAccount({ provider: "jira", externalAccountId: "jira-404", githubId: 404, linkedAt: T })).rejects.toThrow();
        expect(await s.getTrackerAccount("jira", "jira-404")).toBeNull();
        await expect(s.addOwnerNotice({ githubId: 404, kind: "discord-unmapped", subjectId: "chan-404", projectNodeId: null, now: T })).rejects.toThrow();
        expect(await s.ownerNoticesFor(404)).toEqual([]);
      });
    });

    describe("bridge provider, last category and owner notices (ADR 0012, DESIGN.md 3.9)", () => {
      it("a link created without lastCategory reads back null, and setTrackerLinkCategory records the category", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        await s.createTrackerLink(trackerLink({ id: "cat-1", externalId: "60", createdAt: T }));
        expect((await s.getTrackerLink("cat-1"))?.lastCategory).toBeNull();
        await s.setTrackerLinkCategory("cat-1", "done");
        expect((await s.getTrackerLink("cat-1"))?.lastCategory).toBe("done");
        expect((await s.getTrackerLinkForExternal("jira", "60"))?.lastCategory).toBe("done");
        expect((await s.trackerLinksForNodes(["PVTI_1"])).map((l) => l.lastCategory)).toEqual(["done"]);
        expect((await s.trackerLinksForProject("PVT_1")).map((l) => l.lastCategory)).toEqual(["done"]);
        // A missing id is not an error.
        await expect(s.setTrackerLinkCategory("missing", "todo")).resolves.toBeUndefined();
      });

      it("createTrackerLink keeps a lastCategory the link carries", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        await s.createTrackerLink(trackerLink({ id: "cat-2", externalId: "61", createdAt: T, lastCategory: "in_progress" }));
        expect((await s.getTrackerLink("cat-2"))?.lastCategory).toBe("in_progress");
      });

      it("setTrackerLinkTargets fills the three GitHub ids of a reserved link, and a missing id is not an error", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        await s.createTrackerLink(
          trackerLink({ id: "res-1", externalId: "80", githubKind: "draft", repository: null, contentNodeId: null, itemNodeId: null, projectNodeId: null, createdAt: T }),
        );
        await s.setTrackerLinkTargets("res-1", { contentNodeId: "DI_80", itemNodeId: "PVTI_80", projectNodeId: "PVT_80" });
        expect(await s.getTrackerLink("res-1")).toMatchObject({ contentNodeId: "DI_80", itemNodeId: "PVTI_80", projectNodeId: "PVT_80" });
        expect(await s.getTrackerLinkForExternal("jira", "80")).toMatchObject({ contentNodeId: "DI_80", itemNodeId: "PVTI_80", projectNodeId: "PVT_80" });
        expect((await s.trackerLinksForNodes(["PVTI_80"])).map((l) => l.id)).toEqual(["res-1"]);
        expect((await s.trackerLinksForProject("PVT_80")).map((l) => l.id)).toEqual(["res-1"]);
        await expect(s.setTrackerLinkTargets("missing", { contentNodeId: null, itemNodeId: null, projectNodeId: null })).resolves.toBeUndefined();
      });

      it("claimTrackerLinkCategory changes the value only from the value it expects, and null gives a claim back", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        await s.createTrackerLink(trackerLink({ id: "claim-1", externalId: "90", createdAt: T }));
        expect(await s.claimTrackerLinkCategory("claim-1", null, "done")).toBe(true);
        // The value is done now, so a second claim from null finds nothing to change.
        expect(await s.claimTrackerLinkCategory("claim-1", null, "todo")).toBe(false);
        expect((await s.getTrackerLink("claim-1"))?.lastCategory).toBe("done");
        expect(await s.claimTrackerLinkCategory("claim-1", "done", "todo")).toBe(true);
        // A null "to" releases the claim, so the next claim from null works again.
        expect(await s.claimTrackerLinkCategory("claim-1", "todo", null)).toBe(true);
        expect((await s.getTrackerLink("claim-1"))?.lastCategory).toBeNull();
        expect(await s.claimTrackerLinkCategory("claim-1", null, "in_progress")).toBe(true);
        // A missing link is never claimed.
        expect(await s.claimTrackerLinkCategory("missing", null, "done")).toBe(false);
      });

      it("the bridge provider works for links, pending rows, accounts and link codes", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        const link = trackerLink({ id: "bridge-1", provider: "bridge", externalId: "bridge-ticket-1", externalKey: "BR-1", createdAt: T });
        expect(await s.createTrackerLink(link)).toBe(true);
        expect(await s.getTrackerLinkForExternal("bridge", "bridge-ticket-1")).toEqual({ ...link, lastCategory: null, allowPublic: false, routeKey: null });
        expect(await s.getTrackerLinkForExternal("jira", "bridge-ticket-1")).toBeNull();
        expect((await s.trackerLinksForProject("PVT_1")).map((l) => l.id)).toEqual(["bridge-1"]);

        await s.addTrackerPending({ provider: "bridge", externalId: "bridge-ticket-2", accountId: "bridge-acct-2", now: T });
        expect(await s.listTrackerPending("bridge", "bridge-acct-2")).toEqual(["bridge-ticket-2"]);
        await s.removeTrackerPending("bridge", "bridge-ticket-2");
        expect(await s.listTrackerPending("bridge", "bridge-acct-2")).toEqual([]);

        const account = { provider: "bridge" as const, externalAccountId: "bridge-acct-1", githubId: 7, linkedAt: T };
        expect(await s.setTrackerAccount(account)).toBe(true);
        expect(await s.getTrackerAccount("bridge", "bridge-acct-1")).toEqual(account);

        const info = { provider: "bridge" as const, externalAccountId: "bridge-acct-1", displayName: "Bridge Person" };
        const code = await s.createTrackerLinkCode(info, 60 * SECOND);
        expect(await s.peekTrackerLinkCode(code)).toEqual(info);
        expect(await s.consumeTrackerLinkCode(code)).toEqual(info);
        expect(await s.consumeTrackerLinkCode(code)).toBeNull();
      });

      it("owner notices list newest first for one person, and dismissing clears only that person's", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        const T = Date.now();
        await s.addOwnerNotice({ githubId: 7, kind: "discord-unmapped", subjectId: "chan-1", projectNodeId: null, now: T });
        await s.addOwnerNotice({ githubId: 7, kind: "chat-titles-off", subjectId: "chat-9", projectNodeId: "PVT_1", now: T + 1 });
        await s.addOwnerNotice({ githubId: 8, kind: "discord-titles-off", subjectId: "chan-2", projectNodeId: "PVT_2", now: T + 2 });
        expect(await s.ownerNoticesFor(7)).toEqual([
          { id: expect.any(Number), kind: "chat-titles-off", subjectId: "chat-9", projectNodeId: "PVT_1", createdAt: T + 1 },
          { id: expect.any(Number), kind: "discord-unmapped", subjectId: "chan-1", projectNodeId: null, createdAt: T },
        ]);
        expect((await s.ownerNoticesFor(8)).map((n) => n.subjectId)).toEqual(["chan-2"]);
        // Owner notices are not pruned, however old they are.
        await s.prune({ now: T + 400 * DAY, deliveryDays: 14, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
        expect(await s.ownerNoticesFor(7)).toHaveLength(2);
        expect((await s.dismissOwnerNotices(7)).map((n) => n.subjectId)).toEqual(["chat-9", "chan-1"]);
        expect(await s.ownerNoticesFor(7)).toEqual([]);
        expect((await s.ownerNoticesFor(8)).map((n) => n.subjectId)).toEqual(["chan-2"]);
        expect(await s.dismissOwnerNotices(7)).toEqual([]);
      });

      it("dismissOwnerNotices with ids deletes only the named notices of that person, and returns them", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        const T = Date.now();
        await s.addOwnerNotice({ githubId: 7, kind: "discord-unmapped", subjectId: "chan-a", projectNodeId: null, now: T });
        await s.addOwnerNotice({ githubId: 7, kind: "chat-titles-off", subjectId: "chat-b", projectNodeId: "PVT_1", now: T + 1 });
        await s.addOwnerNotice({ githubId: 8, kind: "discord-titles-off", subjectId: "chan-c", projectNodeId: "PVT_2", now: T + 2 });
        const mine = await s.ownerNoticesFor(7);
        const theirs = await s.ownerNoticesFor(8);
        // Another person's ids remove nothing: neither theirs nor this person's.
        expect(await s.dismissOwnerNotices(7, theirs.map((n) => n.id))).toEqual([]);
        expect(await s.ownerNoticesFor(7)).toEqual(mine);
        expect(await s.ownerNoticesFor(8)).toEqual(theirs);
        // An empty list deletes nothing.
        expect(await s.dismissOwnerNotices(7, [])).toEqual([]);
        expect(await s.ownerNoticesFor(7)).toEqual(mine);
        // Only the named notice goes. The other person's id in the same list is ignored.
        expect(await s.dismissOwnerNotices(7, [mine[0]!.id, theirs[0]!.id])).toEqual([mine[0]]);
        expect((await s.ownerNoticesFor(7)).map((n) => n.subjectId)).toEqual(["chan-a"]);
        expect(await s.ownerNoticesFor(8)).toEqual(theirs);
        // With no ids, the rest of this person's notices go, and the other person's stay.
        expect((await s.dismissOwnerNotices(7)).map((n) => n.subjectId)).toEqual(["chan-a"]);
        expect(await s.ownerNoticesFor(7)).toEqual([]);
        expect(await s.ownerNoticesFor(8)).toEqual(theirs);
      });

      it("owner notices with the same time list the later one first, and at most 50 come back", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const T = Date.now();
        for (let i = 0; i <= 50; i++) {
          await s.addOwnerNotice({ githubId: 7, kind: "chat-titles-off", subjectId: `chat-${i}`, projectNodeId: null, now: T });
        }
        const listed = await s.ownerNoticesFor(7);
        expect(listed).toHaveLength(50);
        // The times tie, so the higher id comes first and the oldest insert (chat-0) is the one left out.
        expect(listed[0]!.subjectId).toBe("chat-50");
        expect(listed[49]!.subjectId).toBe("chat-1");
      });
    });

    describe("calendar feeds (the calendar contract)", () => {
      const sources = { repos: ["acme/web", "acme/api"], boards: ["acme/1"] };

      it("creates a feed that stores only the token's hash, and returns no token or hash", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const token = "calendar-token-create";
        const hash = hashSecret(token);
        const feed = await s.createCalendarFeed(7, hash, "Work", sources);
        expect(feed).toMatchObject({ githubId: 7, label: "Work", sources: { repos: ["acme/web", "acme/api"], boards: ["acme/1"] } });
        expect(feed.id).toEqual(expect.any(String));
        expect(Object.keys(feed).sort()).toEqual(["createdAt", "githubId", "id", "label", "sources", "updatedAt"]);
        expect(JSON.stringify(feed)).not.toContain(token);
        expect(JSON.stringify(feed)).not.toContain(hash);
        // The hash is the lookup key. The token itself is not a key: nothing was stored under it.
        expect(await s.calendarFeedForToken(hash)).toEqual(feed);
        expect(await s.calendarFeedForToken(token)).toBeNull();
        // The same hash cannot back a second feed.
        await expect(s.createCalendarFeed(7, hash, "Again", sources)).rejects.toThrow();
      });

      it("holds the active-feed limit when creates run at once, and counts only active feeds", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const attempts = Array.from({ length: 6 }, (_, i) => s.createCalendarFeed(7, hashSecret(`race-${i}`), `Feed ${i}`, sources, { maxActive: 3 }));
        const results = await Promise.allSettled(attempts);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
        const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        expect(refused).toHaveLength(3);
        for (const r of refused) expect(r.reason).toBeInstanceOf(CalendarFeedLimitError);
        expect(await s.listCalendarFeeds(7)).toHaveLength(3);
        // A revoked feed frees its place.
        const [first] = await s.listCalendarFeeds(7);
        expect(await s.revokeCalendarFeed(7, first!.id)).toBe(true);
        await expect(s.createCalendarFeed(7, hashSecret("after-revoke"), "After", sources, { maxActive: 3 })).resolves.toMatchObject({ label: "After" });
      });

      it("calendarFeedForToken resolves an active feed's hash and returns null for an unknown hash", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const feed = await s.createCalendarFeed(7, hashSecret("known"), "Known", sources);
        expect(await s.calendarFeedForToken(hashSecret("known"))).toEqual(feed);
        expect(await s.calendarFeedForToken(hashSecret("unknown"))).toBeNull();
      });

      it("lists a person's active feeds newest first, leaves out revoked feeds and other people's feeds", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        await s.createCalendarFeed(7, hashSecret("first"), "First", sources);
        await sleep(10);
        const second = await s.createCalendarFeed(7, hashSecret("second"), "Second", sources);
        await sleep(10);
        await s.createCalendarFeed(7, hashSecret("third"), "Third", sources);
        await s.createCalendarFeed(8, hashSecret("theirs"), "Theirs", sources);
        expect(await s.revokeCalendarFeed(7, second.id)).toBe(true);
        expect((await s.listCalendarFeeds(7)).map((f) => f.label)).toEqual(["Third", "First"]);
        expect((await s.listCalendarFeeds(8)).map((f) => f.label)).toEqual(["Theirs"]);
        expect(await s.listCalendarFeeds(9)).toEqual([]);
      });

      it("updateCalendarFeed changes the label and sources, moves updatedAt forward, and keeps the hash resolvable", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const hash = hashSecret("keeps-its-token");
        const created = await s.createCalendarFeed(7, hash, "Old", sources);
        await sleep(10);
        const updated = await s.updateCalendarFeed(7, created.id, { label: "New", sources: { repos: ["zeta/last"], boards: [] } });
        expect(updated).toMatchObject({ id: created.id, githubId: 7, label: "New", sources: { repos: ["zeta/last"], boards: [] } });
        expect(updated!.createdAt).toBe(created.createdAt);
        expect(Date.parse(updated!.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
        expect(await s.calendarFeedForToken(hash)).toEqual(updated);
      });

      it("updateCalendarFeed and revokeCalendarFeed refuse another person's feed", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        const hash = hashSecret("not-theirs");
        const feed = await s.createCalendarFeed(7, hash, "Mine", sources);
        expect(await s.updateCalendarFeed(8, feed.id, { label: "Stolen", sources: { repos: [], boards: [] } })).toBeNull();
        expect(await s.revokeCalendarFeed(8, feed.id)).toBe(false);
        expect(await s.calendarFeedForToken(hash)).toEqual(feed);
        expect((await s.listCalendarFeeds(7)).map((f) => f.label)).toEqual(["Mine"]);
      });

      it("updateCalendarFeed and revokeCalendarFeed refuse a revoked feed", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const feed = await s.createCalendarFeed(7, hashSecret("revoked-first"), "Gone", sources);
        expect(await s.revokeCalendarFeed(7, feed.id)).toBe(true);
        expect(await s.updateCalendarFeed(7, feed.id, { label: "Late", sources })).toBeNull();
        expect(await s.revokeCalendarFeed(7, feed.id)).toBe(false);
      });

      it("revokeCalendarFeed makes the token's hash unresolvable and keeps the feed out of the list", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const hash = hashSecret("revoke-me");
        const feed = await s.createCalendarFeed(7, hash, "Revoke", sources);
        expect(await s.calendarFeedForToken(hash)).toEqual(feed);
        expect(await s.revokeCalendarFeed(7, feed.id)).toBe(true);
        expect(await s.calendarFeedForToken(hash)).toBeNull();
        expect(await s.listCalendarFeeds(7)).toEqual([]);
      });

      it("repos and boards round-trip exactly, in the order given, and empty lists stay empty arrays", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const order = { repos: ["zeta/last", "acme/web", "Acme/API"], boards: ["acme/12", "acme/3", "acme/7"] };
        const feed = await s.createCalendarFeed(7, hashSecret("order"), "Order", order);
        expect(feed.sources).toEqual(order);
        expect((await s.calendarFeedForToken(hashSecret("order")))!.sources).toEqual(order);
        expect((await s.listCalendarFeeds(7)).find((f) => f.id === feed.id)!.sources).toEqual(order);
        const empty = await s.createCalendarFeed(7, hashSecret("empty"), "Empty", { repos: [], boards: [] });
        expect(empty.sources).toEqual({ repos: [], boards: [] });
        expect((await s.calendarFeedForToken(hashSecret("empty")))!.sources).toEqual({ repos: [], boards: [] });
      });
    });

    describe("chat identities, command channels and Teams endpoints (D18)", () => {
      it("a chat link code names the person who made it, is spent on first use, and ignores case and dashes", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const code = await s.createChatLinkCode(7, 60_000);
        expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
        expect(await s.consumeChatLinkCode(code.toLowerCase().replace(/-/g, " "))).toBe(7);
        expect(await s.consumeChatLinkCode(code)).toBeNull();
        expect(await s.consumeChatLinkCode("not-a-code")).toBeNull();

        expect(await s.githubIdForChatIdentity("slack", "T1:U1")).toBeNull();
        await s.linkChatIdentity("slack", "T1:U1", 7);
        expect(await s.githubIdForChatIdentity("slack", "T1:U1")).toBe(7);
        // The same user id on the other platform is a different identity.
        expect(await s.githubIdForChatIdentity("teams", "T1:U1")).toBeNull();
        expect((await s.chatIdentitiesFor(7)).map((i) => [i.platform, i.externalUserId])).toEqual([["slack", "T1:U1"]]);
      });

      it("an expired chat link code does nothing and is pruned with the link codes", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const code = await s.createChatLinkCode(7, -1_000);
        expect(await s.consumeChatLinkCode(code)).toBeNull();
        await s.createChatLinkCode(7, -1_000);
        const counts = await s.prune({ now: Date.now(), deliveryDays: 30, doneJobDays: 7, deadJobDays: 30, runDays: 30 });
        expect(counts.linkCodes).toBeGreaterThanOrEqual(1);
      });

      it("maps a chat channel to a project, replaces it, and unlinking removes only the unlinked person's channels on that platform", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        await s.linkChatIdentity("slack", "T1:U1", 7);
        await s.linkChatIdentity("teams", "TEN:A1", 7);
        await s.linkChatIdentity("slack", "T1:U2", 8);
        const c = { platform: "slack" as const, workspaceId: "T1", channelId: "C1", projectNodeId: "PVT_1", owner: "acme", linkedBy: 7 };
        await s.setChatInboundChannel(c);
        await s.setChatInboundChannel({ ...c, channelId: "C2", linkedBy: 8 });
        await s.setChatInboundChannel({ ...c, platform: "teams", workspaceId: "TEN", channelId: "19:abc" });
        expect(await s.getChatInboundChannel("slack", "T1", "C1")).toEqual(c);
        await s.setChatInboundChannel({ ...c, projectNodeId: "PVT_2" });
        expect((await s.getChatInboundChannel("slack", "T1", "C1"))?.projectNodeId).toBe("PVT_2");
        expect(await s.getChatInboundChannel("slack", "T2", "C1")).toBeNull();

        await s.unlinkChatIdentity("slack", "T1:U1");
        expect(await s.githubIdForChatIdentity("slack", "T1:U1")).toBeNull();
        expect(await s.getChatInboundChannel("slack", "T1", "C1")).toBeNull();
        expect(await s.getChatInboundChannel("slack", "T1", "C2")).not.toBeNull();
        expect(await s.getChatInboundChannel("teams", "TEN", "19:abc")).not.toBeNull();
        expect(await s.githubIdForChatIdentity("teams", "TEN:A1")).toBe(7);
        // Unlinking an identity that is not linked does nothing.
        await s.unlinkChatIdentity("slack", "T9:U9");
      });

      it("keeps Teams endpoints per person: only the creator sets the token or deletes", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        const e = await s.createTeamsEndpoint({ label: "Engineering", createdBy: 7 });
        expect(e).toMatchObject({ label: "Engineering", secretSealed: null, createdBy: 7 });
        expect(e.id).toMatch(/^[A-Za-z0-9_-]{20,}$/);
        expect(await s.setTeamsEndpointSecret(8, e.id, "sealed-by-8")).toBe(false);
        expect(await s.setTeamsEndpointSecret(7, e.id, "sealed")).toBe(true);
        expect((await s.getTeamsEndpoint(e.id))?.secretSealed).toBe("sealed");
        expect((await s.listTeamsEndpoints(7)).map((x) => x.id)).toEqual([e.id]);
        expect(await s.listTeamsEndpoints(8)).toEqual([]);
        expect(await s.deleteTeamsEndpoint(8, e.id)).toBe(false);
        expect(await s.deleteTeamsEndpoint(7, e.id)).toBe(true);
        expect(await s.getTeamsEndpoint(e.id)).toBeNull();
      });
    });

    describe("knownDeliveries and peekLinkCode", () => {
      it("reports which delivery ids are already in the ledger", async () => {
        const s = await openOne();
        await s.enqueueEvent({ deliveryId: "known-1", eventName: "push", event: event({ deliveryId: "known-1" }), sinks: [], now: Date.now() });
        expect([...(await s.knownDeliveries(["known-1", "unknown-1"]))]).toEqual(["known-1"]);
        expect((await s.knownDeliveries([])).size).toBe(0);
      });

      it("peeks a link code without consuming it", async () => {
        const s = await openOne();
        const code = await s.createLinkCode("discord-9", 60 * SECOND);
        expect(await s.peekLinkCode(code)).toBe("discord-9");
        expect(await s.peekLinkCode("nope")).toBeNull();
        expect(await s.consumeLinkCode(code)).toBe("discord-9");
        expect(await s.peekLinkCode(code)).toBeNull();
      });
    });

    describe("tracker comment claims (migration 015)", () => {
      it("claims each comment once per direction, gives a claim back, and drops claims with their link", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const link = trackerLink({ id: "a".repeat(64), externalId: "10001", createdAt: Date.now() });
        await s.createTrackerLink(link);
        expect(await s.claimTrackerComment(link.id, "to_tracker", "IC_1")).toBe(true);
        expect(await s.claimTrackerComment(link.id, "to_tracker", "IC_1")).toBe(false);
        expect(await s.claimTrackerComment(link.id, "to_github", "IC_1")).toBe(true);
        await s.releaseTrackerComment(link.id, "to_tracker", "IC_1");
        expect(await s.claimTrackerComment(link.id, "to_tracker", "IC_1")).toBe(true);
        await s.deleteTrackerLink(link.id);
        await s.createTrackerLink(link);
        expect(await s.claimTrackerComment(link.id, "to_tracker", "IC_1")).toBe(true);
      });

      it("refuses a claim for a link that does not exist", async () => {
        const s = await openOne();
        await expect(s.claimTrackerComment("b".repeat(64), "to_github", "c1")).rejects.toThrow();
      });
    });

    describe("hasDiscordLink (the setup checklist)", () => {
      it("is true once a Discord account is linked to the GitHub account, and false again after unlinking", async () => {
        const s = await openOne();
        await addUser(s, 7);
        expect(await s.hasDiscordLink(7)).toBe(false);
        await s.linkDiscord("d1", 7);
        expect(await s.hasDiscordLink(7)).toBe(true);
        expect(await s.hasDiscordLink(8)).toBe(false);
        await s.unlinkDiscord("d1");
        expect(await s.hasDiscordLink(7)).toBe(false);
      });
    });

    describe("push devices and preferences (migration 014, ADR 0015)", () => {
      const keys = { p256dh: "BPk", auth: "au" };

      it("registers devices, lists them oldest first, and gives the sender their endpoints", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const a = await s.addPushDevice({ githubId: 7, endpoint: "https://fcm.googleapis.com/fcm/send/a", keys, label: "Chrome on macOS" });
        await sleep(5);
        await s.addPushDevice({ githubId: 7, endpoint: "https://web.push.apple.com/b", keys, label: "Safari on iPhone" });
        expect((await s.pushDevices(7)).map((d) => d.label)).toEqual(["Chrome on macOS", "Safari on iPhone"]);
        expect(JSON.stringify(await s.pushDevices(7))).not.toContain("https://");
        const targets = await s.pushTargets(7);
        expect(targets[0]).toMatchObject({ id: a.id, endpoint: "https://fcm.googleapis.com/fcm/send/a", keys });
        expect(a.lastSentAt).toBeNull();
      });

      it("re-registering the same browser replaces it, even for another person", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        const first = await s.addPushDevice({ githubId: 7, endpoint: "https://fcm.googleapis.com/fcm/send/same", keys, label: "Old" });
        const again = await s.addPushDevice({ githubId: 8, endpoint: "https://fcm.googleapis.com/fcm/send/same", keys: { p256dh: "new", auth: "new" }, label: "New" });
        expect(again.id).toBe(first.id);
        expect(await s.pushDevices(7)).toEqual([]);
        expect((await s.pushTargets(8))[0]).toMatchObject({ label: "New", keys: { p256dh: "new", auth: "new" } });
      });

      it("keeps at most 10 devices a person, dropping the oldest", async () => {
        const s = await openOne();
        await addUser(s, 7);
        for (let i = 0; i < 12; i++) {
          await s.addPushDevice({ githubId: 7, endpoint: `https://fcm.googleapis.com/fcm/send/${i}`, keys, label: `Device ${i}` });
          await sleep(2);
        }
        const labels = (await s.pushDevices(7)).map((d) => d.label);
        expect(labels).toHaveLength(10);
        expect(labels[0]).toBe("Device 2");
        expect(labels.at(-1)).toBe("Device 11");
      });

      it("removes a person's own device, or any device when the push service says it is gone", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const d = await s.addPushDevice({ githubId: 7, endpoint: "https://fcm.googleapis.com/fcm/send/x", keys, label: "X" });
        expect(await s.removePushDevice(8, d.id)).toBe(false);
        expect(await s.removePushDevice(null, d.id)).toBe(true);
        expect(await s.removePushDevice(7, d.id)).toBe(false);
        expect(await s.pushDevices(7)).toEqual([]);
      });

      it("records the last send", async () => {
        const s = await openOne();
        await addUser(s, 7);
        const d = await s.addPushDevice({ githubId: 7, endpoint: "https://fcm.googleapis.com/fcm/send/x", keys, label: "X" });
        await s.markPushSent(d.id, 1_700_000_000_000);
        expect((await s.pushDevices(7))[0]?.lastSentAt).toBe(1_700_000_000_000);
      });

      it("defaults every kind on, and picks recipients with a device and that kind on", async () => {
        const s = await openOne();
        for (const id of [7, 8, 9]) await addUser(s, id);
        expect(await s.pushPreferences(7)).toEqual({ reviewRequested: true, assigned: true, mentioned: true });
        await s.addPushDevice({ githubId: 7, endpoint: "https://fcm.googleapis.com/fcm/send/7", keys, label: "7" });
        await s.addPushDevice({ githubId: 8, endpoint: "https://fcm.googleapis.com/fcm/send/8", keys, label: "8" });
        await s.setPushPreferences(8, { reviewRequested: false, assigned: true, mentioned: true });
        expect(await s.pushPreferences(8)).toEqual({ reviewRequested: false, assigned: true, mentioned: true });
        // 9 has no device; 8 turned review requests off.
        expect(await s.pushRecipients([7, 8, 9], "review_requested")).toEqual([7]);
        expect(await s.pushRecipients([9, 8, 7, 8], "assigned")).toEqual([7, 8]);
        expect(await s.pushRecipients([], "mentioned")).toEqual([]);
      });

      it("finds open.project users by login, ignoring case", async () => {
        const s = await openOne();
        await addUser(s, 7);
        await addUser(s, 8);
        expect(await s.githubIdsForLogins(["USER-7", "user-8", "stranger"])).toEqual([7, 8]);
        expect(await s.githubIdsForLogins([])).toEqual([]);
      });
    });

    describe("board column limits (migration 013)", () => {
      it("sets, replaces and removes a column's limit, per project and field", async () => {
        const s = await openOne();
        await s.setColumnLimit({ projectNodeId: "PVT_1", fieldId: "F_STATUS", optionId: "s_prog", limit: 3, setBy: 7 });
        await s.setColumnLimit({ projectNodeId: "PVT_1", fieldId: "F_STATUS", optionId: "s_review", limit: 2, setBy: 7 });
        await s.setColumnLimit({ projectNodeId: "PVT_2", fieldId: "F_STATUS", optionId: "s_prog", limit: 9, setBy: 8 });
        await s.setColumnLimit({ projectNodeId: "PVT_1", fieldId: "F_STATUS", optionId: "s_prog", limit: 4, setBy: 8 });
        expect(await s.columnLimits("PVT_1")).toEqual([
          { projectNodeId: "PVT_1", fieldId: "F_STATUS", optionId: "s_prog", limit: 4, setBy: 8 },
          { projectNodeId: "PVT_1", fieldId: "F_STATUS", optionId: "s_review", limit: 2, setBy: 7 },
        ]);
        await s.setColumnLimit({ projectNodeId: "PVT_1", fieldId: "F_STATUS", optionId: "s_prog", limit: null, setBy: 7 });
        expect((await s.columnLimits("PVT_1")).map((l) => l.optionId)).toEqual(["s_review"]);
        expect((await s.columnLimits("PVT_2"))[0]?.limit).toBe(9);
        expect(await s.columnLimits("PVT_none")).toEqual([]);
      });

      it("refuses a limit outside 1 to 999, and removing a limit that isn't there is fine", async () => {
        const s = await openOne();
        for (const limit of [0, 1000, 2.5]) {
          await expect(s.setColumnLimit({ projectNodeId: "PVT_1", fieldId: "F", optionId: "o", limit, setBy: 7 })).rejects.toThrow(/1 to 999/);
        }
        await s.setColumnLimit({ projectNodeId: "PVT_1", fieldId: "F", optionId: "o", limit: null, setBy: 7 });
        expect(await s.columnLimits("PVT_1")).toEqual([]);
      });
    });
  });
}

function trackerLink(over: Partial<TrackerLink> & Pick<TrackerLink, "id" | "externalId" | "createdAt">): TrackerLink {
  return {
    provider: "jira",
    externalKey: "PHQ-12",
    externalUrl: "https://example.atlassian.net/browse/PHQ-12",
    githubKind: "issue",
    owner: "acme",
    repository: "acme/web",
    contentNodeId: "I_1",
    itemNodeId: "PVTI_1",
    projectNodeId: "PVT_1",
    syncStatus: true,
    createdBy: 7,
    ...over,
  };
}

function chat(over: Partial<ChatChannel> & Pick<ChatChannel, "id" | "projectNodeId">): ChatChannel {
  return {
    platform: "slack",
    owner: "acme",
    installationId: null,
    webhookUrlSealed: "v1:SEALED",
    linkedBy: 7,
    createdAt: Date.now(),
    ...over,
  };
}

function rule(over: Partial<AutomationRule> & Pick<AutomationRule, "id">): AutomationRule {
  return {
    owner: "acme",
    projectNodeId: "PVT_1",
    name: "Rule",
    enabled: true,
    definition: { trigger: "pull_request.closed" },
    createdBy: 7,
    disabledReason: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}
