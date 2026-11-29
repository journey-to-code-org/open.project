// Schedule timing with fixed zones across daylight-saving changes, the claim-once tick, and D22 disabling.
import type { ActingGateways } from "@open-project/core";
import { MemoryStore, type DiscordSchedule } from "@open-project/store";
import { describe, expect, it, vi } from "vitest";
import { isValidTimeZone, localDate, nextRunAt, REASON_REAUTH, REASON_UNMAPPED, runDueSchedules, schedulesTask, zonedTimeToUtc } from "./schedules";
import { fixtureProject, issueItem } from "./test-support";

const iso = (t: number) => new Date(t).toISOString();
const at = (s: string) => Date.parse(s);

describe("nextRunAt", () => {
  it("keeps 09:00 local across the US spring-forward change (EST to EDT)", () => {
    // 2026-03-08 is the change in America/New_York. 09:00 EST is 14:00Z, 09:00 EDT is 13:00Z.
    expect(iso(nextRunAt("09:00", "America/New_York", at("2026-03-07T15:00:00Z")))).toBe("2026-03-08T13:00:00.000Z");
    expect(iso(nextRunAt("09:00", "America/New_York", at("2026-03-06T15:00:00Z")))).toBe("2026-03-07T14:00:00.000Z");
  });

  it("keeps 09:00 local across the US fall-back change (EDT to EST)", () => {
    expect(iso(nextRunAt("09:00", "America/New_York", at("2026-10-31T14:00:00Z")))).toBe("2026-11-01T14:00:00.000Z");
  });

  it("keeps 08:00 local across the UK change (GMT to BST)", () => {
    expect(iso(nextRunAt("08:00", "Europe/London", at("2026-03-28T09:00:00Z")))).toBe("2026-03-29T07:00:00.000Z");
    expect(iso(nextRunAt("08:00", "Europe/London", at("2026-10-24T09:00:00Z")))).toBe("2026-10-25T08:00:00.000Z");
  });

  it("runs a time inside the spring-forward gap just after the gap, without skipping the day", () => {
    // 02:30 does not exist on 2026-03-08 in New York; 03:30 EDT is 07:30Z.
    expect(iso(nextRunAt("02:30", "America/New_York", at("2026-03-08T05:00:00Z")))).toBe("2026-03-08T07:30:00.000Z");
  });

  it("runs the first occurrence of a time in the fall-back overlap", () => {
    // 01:30 happens twice on 2026-11-01 in New York: 05:30Z (EDT) first.
    expect(iso(zonedTimeToUtc("America/New_York", 2026, 11, 1, 1, 30))).toBe("2026-11-01T05:30:00.000Z");
  });

  it("uses today when the time is still ahead, and tomorrow when it has passed or is now", () => {
    expect(iso(nextRunAt("09:00", "America/New_York", at("2026-03-10T12:00:00Z")))).toBe("2026-03-10T13:00:00.000Z");
    expect(iso(nextRunAt("09:00", "America/New_York", at("2026-03-10T13:00:00Z")))).toBe("2026-03-11T13:00:00.000Z");
  });

  it("handles half-hour zones and UTC", () => {
    expect(iso(nextRunAt("09:00", "Asia/Kolkata", at("2026-06-01T00:00:00Z")))).toBe("2026-06-01T03:30:00.000Z");
    expect(iso(nextRunAt("23:59", "UTC", at("2026-06-01T23:59:30Z")))).toBe("2026-06-02T23:59:00.000Z");
  });

  it("rejects a bad time or zone", () => {
    expect(() => nextRunAt("9:00", "UTC", 0)).toThrow(RangeError);
    expect(() => nextRunAt("24:00", "UTC", 0)).toThrow(RangeError);
    expect(() => nextRunAt("09:00", "Mars/Olympus", 0)).toThrow(RangeError);
    expect(isValidTimeZone("Europe/London")).toBe(true);
    expect(isValidTimeZone("not a zone")).toBe(false);
  });

  it("gives the local date in the zone", () => {
    expect(localDate("Asia/Tokyo", at("2026-06-01T20:00:00Z"))).toBe("2026-06-02");
  });
});

function schedule(over: Partial<DiscordSchedule> = {}): DiscordSchedule {
  return {
    id: "standup:c1",
    channelId: "c1",
    kind: "standup",
    localTime: "09:00",
    timezone: "UTC",
    createdBy: 7,
    enabled: true,
    nextRunAt: at("2026-11-29T09:00:00Z"),
    lastRunAt: null,
    disabledReason: null,
    ...over,
  };
}

async function setup(o: { forUser?: () => Promise<ActingGateways>; mapped?: boolean } = {}) {
  const clock = { t: at("2026-11-29T09:00:10Z") };
  const store = new MemoryStore(() => clock.t);
  if (o.mapped !== false) await store.setChannelProject({ channelId: "c1", guildId: "g1", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
  const item = { ...issueItem("I1", "o/r", 4, "Write docs"), updatedAt: "2026-11-29T08:00:00Z" };
  const gw = {
    projects: { getProject: vi.fn(async () => fixtureProject([item])) },
    repos: { getRepo: vi.fn(async (owner: string, name: string) => ({ id: "R_1", nameWithOwner: `${owner}/${name}`, visibility: "PUBLIC" })) },
    pulls: { list: vi.fn(async () => ({ items: [], nextCursor: null })) },
  } as unknown as ActingGateways;
  const send = vi.fn(async (_c: string, _t: string) => {});
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const forUser = vi.fn(o.forUser ?? (async () => gw));
  return { store, send, log, forUser, clock, deps: { store, forUser, send, log } };
}

describe("runDueSchedules", () => {
  it("posts a due standup as its creator and writes the real next run", async () => {
    const { store, deps, send, forUser, clock } = await setup();
    await store.upsertSchedule(schedule());
    const r = await runDueSchedules(deps, clock.t);
    expect(r).toEqual({ posted: 1, disabled: 0, failed: 0 });
    expect(forUser).toHaveBeenCalledWith(7);
    expect(send).toHaveBeenCalledWith("c1", expect.stringContaining("Write docs"));
    const [s] = await store.schedulesForChannel("c1");
    expect(s).toMatchObject({ lastRunAt: clock.t, nextRunAt: at("2026-11-30T09:00:00Z"), enabled: true });
  });

  it("a tick claims a schedule once: a second tick at the same time posts nothing", async () => {
    const { store, deps, send, clock } = await setup();
    await store.upsertSchedule(schedule());
    const task = schedulesTask(deps);
    await Promise.all([task.run(clock.t), task.run(clock.t)]);
    await task.run(clock.t + 30_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does nothing before the schedule is due", async () => {
    const { store, deps, send } = await setup();
    await store.upsertSchedule(schedule());
    await runDueSchedules(deps, at("2026-11-29T08:59:59Z"));
    expect(send).not.toHaveBeenCalled();
  });

  it("is a 30-second worker task named discord-schedules", async () => {
    const { deps } = await setup();
    expect(schedulesTask(deps)).toMatchObject({ name: "discord-schedules", everyMs: 30_000 });
  });

  it("disables the schedule with a reason when the creator lost their sign-in (D22)", async () => {
    const reauth = Object.assign(new Error("sign in again"), { name: "ReauthRequired" });
    const { store, deps, send, clock } = await setup({ forUser: async () => Promise.reject(reauth) });
    await store.upsertSchedule(schedule());
    const r = await runDueSchedules(deps, clock.t);
    expect(r.disabled).toBe(1);
    expect(send).not.toHaveBeenCalled();
    const [s] = await store.schedulesForChannel("c1");
    expect(s).toMatchObject({ enabled: false, disabledReason: REASON_REAUTH });
  });

  it("disables the schedule when the channel tracks nothing", async () => {
    const { store, deps, clock } = await setup({ mapped: false });
    await store.upsertSchedule(schedule());
    await runDueSchedules(deps, clock.t);
    expect((await store.schedulesForChannel("c1"))[0]).toMatchObject({ enabled: false, disabledReason: REASON_UNMAPPED });
  });

  it("a schedule disabled by /unlink is never claimed", async () => {
    const { store, deps, send, clock } = await setup();
    await store.linkDiscord("d1", 7);
    await store.upsertSchedule(schedule());
    await store.unlinkDiscord("d1");
    await runDueSchedules(deps, clock.t);
    expect(send).not.toHaveBeenCalled();
    expect((await store.schedulesForChannel("c1"))[0]).toMatchObject({ enabled: false });
  });

  it("a schedule turned off while the run composes is not written back, and nothing is sent", async () => {
    const { store, deps, send, forUser, clock } = await setup();
    const gw = await forUser();
    forUser.mockImplementationOnce(async () => {
      await store.deleteSchedule("standup:c1");
      return gw;
    });
    await store.upsertSchedule(schedule());
    await runDueSchedules(deps, clock.t);
    expect(send).not.toHaveBeenCalled();
    expect(await store.schedulesForChannel("c1")).toEqual([]);
  });

  it("a schedule disabled by /unlink while the run composes stays disabled", async () => {
    const { store, deps, send, forUser, clock } = await setup();
    await store.linkDiscord("d1", 7);
    const gw = await forUser();
    forUser.mockImplementationOnce(async () => {
      await store.unlinkDiscord("d1");
      return gw;
    });
    await store.upsertSchedule(schedule());
    await runDueSchedules(deps, clock.t);
    expect(send).not.toHaveBeenCalled();
    expect((await store.schedulesForChannel("c1"))[0]).toMatchObject({ enabled: false, disabledReason: expect.stringMatching(/unlinked/) });
  });

  it("skips this run on another failure and keeps the schedule", async () => {
    const { store, deps, send, log, clock } = await setup({ forUser: async () => Promise.reject(new Error("GitHub unavailable")) });
    await store.upsertSchedule(schedule());
    const r = await runDueSchedules(deps, clock.t);
    expect(r.failed).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect((await store.schedulesForChannel("c1"))[0]).toMatchObject({ enabled: true, nextRunAt: at("2026-11-30T09:00:00Z") });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("GitHub unavailable");
  });
});
