import { describe, expect, it } from "vitest";
import { chipFocusAfterRemove } from "./picker-focus";

describe("chipFocusAfterRemove", () => {
  it("focuses the next chip, which takes the removed chip's place", () => {
    // Chips @a @b @c; removing @a leaves @b at index 0.
    expect(chipFocusAfterRemove(0, 3)).toBe(0);
    expect(chipFocusAfterRemove(1, 3)).toBe(1);
  });

  it("falls back to the search input when the last chip is removed", () => {
    expect(chipFocusAfterRemove(2, 3)).toBe(-1);
  });

  it("falls back to the search input when no chip is left", () => {
    expect(chipFocusAfterRemove(0, 1)).toBe(-1);
  });
});
