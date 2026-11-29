import { afterEach, describe, expect, it } from "vitest";
import { registerMappingChecker, registerTask, registeredMappingCheckers, registeredTasks, resetWorkerRegistry } from "./worker";

const task = (name: string, everyMs: number | "continuous" = 30_000) => ({ name, everyMs, run: async (_now: number) => {} });

describe("worker task registry", () => {
  afterEach(() => resetWorkerRegistry());

  it("keeps registration order", () => {
    registerTask(task("discord-schedules", 30_000));
    registerTask(task("outbox", "continuous"));
    registerTask(task("reconcile", 6 * 3_600_000));
    expect(registeredTasks().map((t) => t.name)).toEqual(["discord-schedules", "outbox", "reconcile"]);
    expect(registeredTasks()[1]?.everyMs).toBe("continuous");
  });

  it("refuses a second task with the same name", () => {
    registerTask(task("prune", 3_600_000));
    expect(() => registerTask(task("prune", 60_000))).toThrow(/already registered: prune/);
    expect(registeredTasks()).toHaveLength(1);
    expect(registeredTasks()[0]?.everyMs).toBe(3_600_000);
  });

  it("refuses a zero, negative or NaN interval, and an empty name", () => {
    expect(() => registerTask(task("a", 0))).toThrow(/everyMs/);
    expect(() => registerTask(task("b", -5))).toThrow(/everyMs/);
    expect(() => registerTask(task("c", Number.NaN))).toThrow(/everyMs/);
    expect(() => registerTask(task(""))).toThrow(/needs a name/);
    expect(registeredTasks()).toHaveLength(0);
  });

  it("resetWorkerRegistry clears tasks and mapping checkers", () => {
    registerTask(task("x"));
    registerMappingChecker({ kind: "discord", check: async () => {} });
    resetWorkerRegistry();
    expect(registeredTasks()).toHaveLength(0);
    expect(registeredMappingCheckers()).toHaveLength(0);
  });
});

describe("mapping checker registry", () => {
  afterEach(() => resetWorkerRegistry());

  it("keeps each checker and its kind, in order", () => {
    const discord = { kind: "discord" as const, check: async (_now: number) => {} };
    const chat = { kind: "chat" as const, check: async (_now: number) => {} };
    registerMappingChecker(discord);
    registerMappingChecker(chat);
    expect(registeredMappingCheckers()).toEqual([discord, chat]);
  });

  it("refuses the same checker object twice", () => {
    const discord = { kind: "discord" as const, check: async (_now: number) => {} };
    registerMappingChecker(discord);
    expect(() => registerMappingChecker(discord)).toThrow(/already registered/);
    expect(registeredMappingCheckers()).toHaveLength(1);
  });
});
