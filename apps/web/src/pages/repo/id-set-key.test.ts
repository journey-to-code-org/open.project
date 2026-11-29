import { describe, expect, it } from "vitest";
import { idSetKey } from "./view-model";

// LabelsEditor and AssigneesEditor reset their unsaved selection when this key changes. A refresh after a
// sibling editor saves returns a new issue object with the same labels; that must not wipe unsaved ticks.
describe("idSetKey", () => {
  it("is the same for the same set read again into a new array", () => {
    const before = [{ id: "LA_1" }, { id: "LA_2" }].map((l) => l.id);
    const reread = [{ id: "LA_1" }, { id: "LA_2" }].map((l) => l.id);
    expect(reread).not.toBe(before);
    expect(idSetKey(reread)).toBe(idSetKey(before));
  });

  it("does not depend on the order GitHub returns", () => {
    expect(idSetKey(["LA_2", "LA_1"])).toBe(idSetKey(["LA_1", "LA_2"]));
  });

  it("changes when GitHub's set changes, so the editor then shows the new set", () => {
    expect(idSetKey(["LA_1", "LA_3"])).not.toBe(idSetKey(["LA_1", "LA_2"]));
    expect(idSetKey([])).not.toBe(idSetKey(["LA_1"]));
  });
});
