import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChoiceCommitter, COMMIT_DELAY_MS } from "./choice-commit";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(initial = "todo") {
  let current = initial;
  const writes: string[] = [];
  const resolvers: (() => void)[] = [];
  const idle = vi.fn();
  const committer = new ChoiceCommitter({
    current: () => current,
    commit: (value) => {
      writes.push(value);
      return new Promise<void>((resolve) => {
        resolvers.push(() => {
          current = value; // the page re-read GitHub before the write settled
          resolve();
        });
      });
    },
    onIdle: idle,
  });
  const settle = async () => {
    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { committer, writes, idle, settle };
}

describe("ChoiceCommitter", () => {
  it("arrowing Todo to In progress to Done sends one write, for Done only", () => {
    const t = setup();
    t.committer.stage("in-progress");
    vi.advanceTimersByTime(COMMIT_DELAY_MS - 1);
    t.committer.stage("done");
    vi.advanceTimersByTime(COMMIT_DELAY_MS - 1);
    expect(t.writes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.writes).toEqual(["done"]);
  });

  it("sends the staged step at once on Enter or blur", () => {
    const t = setup();
    t.committer.stage("in-progress");
    t.committer.flush();
    expect(t.writes).toEqual(["in-progress"]);
    vi.advanceTimersByTime(COMMIT_DELAY_MS * 2);
    expect(t.writes).toEqual(["in-progress"]);
  });

  it("writes a pointer pick at once", () => {
    const t = setup();
    t.committer.commit("done");
    expect(t.writes).toEqual(["done"]);
  });

  it("runs one write at a time and then sends only the last choice made meanwhile", async () => {
    const t = setup();
    t.committer.commit("in-progress");
    t.committer.commit("done");
    t.committer.commit("blocked");
    expect(t.writes).toEqual(["in-progress"]);
    await t.settle();
    expect(t.writes).toEqual(["in-progress", "blocked"]);
    await t.settle();
    expect(t.writes).toEqual(["in-progress", "blocked"]);
    expect(t.idle).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the person arrows back to the current value", () => {
    const t = setup();
    t.committer.stage("in-progress");
    t.committer.stage("todo");
    vi.advanceTimersByTime(COMMIT_DELAY_MS);
    expect(t.writes).toEqual([]);
    expect(t.idle).toHaveBeenCalledTimes(1);
  });

  it("drops a staged choice when the select goes away", () => {
    const t = setup();
    t.committer.stage("done");
    t.committer.dispose();
    vi.advanceTimersByTime(COMMIT_DELAY_MS);
    expect(t.writes).toEqual([]);
  });
});
