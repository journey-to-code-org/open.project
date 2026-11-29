import { describe, expect, it } from "vitest";
import { categoryForStatusName, optionForCategory } from "./status";

describe("categoryForStatusName", () => {
  it.each([
    ["Done", "done"],
    ["Completed", "done"],
    ["Closed", "done"],
    ["Merged", "done"],
    ["Shipped", "done"],
    ["Cancelled", "done"],
    ["In progress", "in_progress"],
    ["Doing", "in_progress"],
    ["In review", "in_progress"],
    ["Testing", "in_progress"],
    ["WIP", "in_progress"],
    ["Todo", "todo"],
    ["Backlog", "todo"],
    ["New", "todo"],
    ["Triage", "todo"],
    ["", "todo"],
  ] as const)("maps %j to %s", (name, category) => {
    expect(categoryForStatusName(name)).toBe(category);
  });

  it("trims the name before matching, so whitespace alone is todo", () => {
    expect(categoryForStatusName("  done  ")).toBe("done");
    expect(categoryForStatusName("   ")).toBe("todo");
  });

  it("matches whole words, so a word that contains a keyword is not that category", () => {
    expect(categoryForStatusName("Undone")).toBe("todo");
    expect(categoryForStatusName("Doingly")).toBe("todo");
  });

  it("prefers done over in progress when a name has both", () => {
    expect(categoryForStatusName("In progress, merged")).toBe("done");
  });
});

describe("optionForCategory", () => {
  const options = [
    { id: "O1", name: "Todo" },
    { id: "O2", name: "Doing" },
    { id: "O3", name: "In review" },
    { id: "O4", name: "Done" },
    { id: "O5", name: "Shipped" },
  ];

  it("returns the first option in the category", () => {
    expect(optionForCategory(options, "in_progress")).toEqual({ id: "O2", name: "Doing" });
    expect(optionForCategory(options, "done")).toEqual({ id: "O4", name: "Done" });
  });

  it("returns null when no option is in the category", () => {
    expect(optionForCategory([{ id: "O1", name: "Todo" }], "done")).toBeNull();
    expect(optionForCategory([], "todo")).toBeNull();
  });
});
