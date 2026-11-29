import { describe, expect, it } from "vitest";
import { headMoved, headMovedNotice } from "./view-model";

// A push during review or while the merge dialog is open must not ride on the person's approval or merge:
// the page records the head it showed and sends that, and stops the submit while the live head differs.
describe("headMoved", () => {
  it("is false while the live head is the head the person saw", () => {
    expect(headMoved("aaaaaaa1", "aaaaaaa1")).toBe(false);
  });

  it("is true once a live re-read brings a new head", () => {
    expect(headMoved("aaaaaaa1", "bbbbbbb2")).toBe(true);
  });

  it("is true when the head branch went away after the person started", () => {
    expect(headMoved("aaaaaaa1", null)).toBe(true);
  });
});

describe("headMovedNotice", () => {
  it("says nothing while the head is unchanged", () => {
    expect(headMovedNotice("aaaaaaa1", "aaaaaaa1")).toBeNull();
  });

  it("names both heads when new commits were pushed", () => {
    expect(headMovedNotice("aaaaaaa1111", "bbbbbbb2222")).toBe(
      "New commits were pushed after you started (aaaaaaa to bbbbbbb). Read them before you submit.",
    );
  });

  it("asks for a re-read when the head is gone", () => {
    expect(headMovedNotice("aaaaaaa1", null)).toMatch(/Read the pull request again/);
  });
});
