import { describe, expect, it, vi } from "vitest";
import { saveDraftText } from "./view-model";

const saved = { title: "Plan", body: "old body" };

describe("saveDraftText", () => {
  it("keeps the typed text on a failed save and says so", async () => {
    const typed = { title: "Plan the release", body: "x".repeat(60000) };
    const onSave = vi.fn(async () => "Too many requests");
    const outcome = await saveDraftText(typed, saved, onSave);
    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" && outcome.note).toMatch(/Too many requests/);
    expect(outcome.kind === "failed" && outcome.note).toMatch(/still here/);
    expect(outcome.kind === "failed" && outcome.note).not.toMatch(/back to what GitHub has/);
    // The typed text is never replaced by the saved one.
    expect(typed).toEqual({ title: "Plan the release", body: "x".repeat(60000) });
  });

  it("sends only the changed parts", async () => {
    const onSave = vi.fn(async () => null);
    await expect(saveDraftText({ title: "Plan", body: "new body" }, saved, onSave)).resolves.toEqual({ kind: "saved" });
    expect(onSave).toHaveBeenCalledWith({ body: "new body" });
  });

  it("sends nothing when nothing changed", async () => {
    const onSave = vi.fn(async () => null);
    await expect(saveDraftText(saved, saved, onSave)).resolves.toEqual({ kind: "unchanged" });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("refuses an empty title without a request", async () => {
    const onSave = vi.fn(async () => null);
    await expect(saveDraftText({ title: "  ", body: "b" }, saved, onSave)).resolves.toEqual({ kind: "invalid", note: "A draft needs a title." });
    expect(onSave).not.toHaveBeenCalled();
  });
});
