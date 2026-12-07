import { describe, expect, it } from "vitest";
import { cardMenu } from "./card-menu";
import type { Group } from "./view-model";

const groups: Group[] = [
  { key: "__none__", title: "No status", fieldId: "F", optionId: null, items: [] },
  { key: "a", title: "Todo", fieldId: "F", optionId: "a", items: [] },
  { key: "b", title: "Done", fieldId: "F", optionId: "b", items: [] },
];

describe("cardMenu", () => {
  it("offers Edit, Move up, Move down, then Move to each other column", () => {
    const menu = cardMenu({ moveGroups: groups, currentGroup: "a", canMoveUp: false, canMoveDown: true, redacted: false });
    expect(menu.map((m) => [m.label, !!m.disabled])).toEqual([
      ["Edit…", false],
      ["Move up", true],
      ["Move down", false],
      ["Move to No status", false],
      ["Move to Done", false],
    ]);
    expect(menu.find((m) => m.value === "group:b")?.action).toEqual({ kind: "group", key: "b" });
  });

  it("leaves out Move to when there is only one column", () => {
    const menu = cardMenu({ moveGroups: groups.slice(0, 1), currentGroup: "__none__", canMoveUp: true, canMoveDown: true, redacted: false });
    expect(menu.map((m) => m.value)).toEqual(["edit", "up", "down"]);
  });

  it("gives a redacted item no menu", () => {
    expect(cardMenu({ moveGroups: groups, currentGroup: "a", canMoveUp: true, canMoveDown: true, redacted: true })).toEqual([]);
  });
});
