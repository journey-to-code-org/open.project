import { describe, expect, it } from "vitest";
import { requestSequence } from "./view-model";

describe("requestSequence", () => {
  it("drops an older read that finishes after a newer one", async () => {
    // The read after card A's move is slow; the read after card B's move is fast.
    const reads = requestSequence();
    const applied: string[] = [];
    const settle = (name: string, ms: number) => {
      const read = reads.next();
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          if (read.isLatest()) applied.push(name);
          resolve();
        }, ms),
      );
    };
    await Promise.all([settle("after A (old board)", 20), settle("after B (new board)", 1)]);
    expect(applied).toEqual(["after B (new board)"]);
  });

  it("applies the only read in flight", () => {
    const reads = requestSequence();
    expect(reads.next().isLatest()).toBe(true);
  });

  it("keeps separate sequences apart", () => {
    const a = requestSequence();
    const b = requestSequence();
    const first = a.next();
    b.next();
    expect(first.isLatest()).toBe(true);
  });
});
