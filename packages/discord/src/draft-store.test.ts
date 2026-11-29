import { describe, expect, it } from "vitest";
import { createDraftStore, DEFAULT_DRAFT_TTL_MS } from "./draft-store";

describe("draft store", () => {
  it("returns a stored value once, then nothing", () => {
    const store = createDraftStore(() => 0);
    const id = store.put({ title: "Idea" });
    expect(store.take<{ title: string }>(id)).toEqual({ title: "Idea" });
    expect(store.take(id)).toBeNull();
  });

  it("is still valid just before the 10-minute default and gone at it", () => {
    const clock = { t: 0 };
    const store = createDraftStore(() => clock.t);
    const early = store.put("early");
    clock.t = DEFAULT_DRAFT_TTL_MS - 1;
    expect(store.take(early)).toBe("early");

    const late = store.put("late");
    clock.t = DEFAULT_DRAFT_TTL_MS - 1 + DEFAULT_DRAFT_TTL_MS;
    expect(store.take(late)).toBeNull();
  });

  it("takes nothing for an unknown id", () => {
    expect(createDraftStore(() => 0).take("missing")).toBeNull();
  });

  it("peek reads without removing, and respects the TTL", () => {
    const clock = { t: 0 };
    const store = createDraftStore(() => clock.t);
    const id = store.put("x");
    expect(store.peek(id)).toBe("x");
    expect(store.peek(id)).toBe("x");
    expect(store.take(id)).toBe("x");
    const later = store.put("y");
    clock.t = DEFAULT_DRAFT_TTL_MS;
    expect(store.peek(later)).toBeNull();
  });

  it("gives each draft its own id", () => {
    const store = createDraftStore(() => 0);
    const ids = new Set(Array.from({ length: 50 }, (_, n) => store.put(n)));
    expect(ids.size).toBe(50);
  });
});
