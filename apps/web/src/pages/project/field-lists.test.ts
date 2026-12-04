import type { FieldForEdit } from "@open-project/core";
import { describe, expect, it } from "vitest";
import { buildIterationEdit, buildOptionEdit, iterationRows, listEditing, nextIterationRow, optionRows } from "./field-lists";

const select: FieldForEdit = {
  id: "F1",
  name: "Priority",
  dataType: "SINGLE_SELECT",
  projectId: "P1",
  options: [
    { id: "o1", name: "High", color: "RED", description: "" },
    { id: "o2", name: "Low", color: "GRAY", description: "" },
  ],
};
const sprint: FieldForEdit = {
  id: "F2",
  name: "Sprint",
  dataType: "ITERATION",
  projectId: "P1",
  defaultDuration: 14,
  iterations: [
    { id: "i0", title: "Sprint 0", startDate: "2026-11-02", duration: 14, completed: true },
    { id: "i1", title: "Sprint 1", startDate: "2026-11-16", duration: 14, completed: false },
  ],
};

describe("listEditing", () => {
  it("offers options for select fields (Status included) and iterations for iteration fields", () => {
    const status = { id: "S", name: "Status", dataType: "SINGLE_SELECT" };
    expect(listEditing(status, { status: { id: "S", options: [] } })).toBe("options");
    expect(listEditing({ id: "T", name: "Tags", dataType: "MULTI_SELECT" }, { status: null })).toBe("options");
    expect(listEditing({ id: "I", name: "Sprint", dataType: "ITERATION" }, { status: null })).toBe("iterations");
    expect(listEditing({ id: "N", name: "Notes", dataType: "TEXT" }, { status: null })).toBeNull();
    expect(listEditing({ id: "A", name: "Assignees", dataType: "ASSIGNEES" }, { status: null })).toBeNull();
  });
});

describe("buildOptionEdit", () => {
  it("keeps ids, adds new rows, skips blank new rows, and names what it removes", () => {
    const rows = optionRows(select);
    rows[1]!.removed = true;
    rows.push({ id: null, name: " Medium ", color: "YELLOW", description: "", removed: false }, { id: null, name: "", color: "GRAY", description: "", removed: false });
    const built = buildOptionEdit(select, rows);
    expect(built).toEqual({
      request: {
        options: [
          { id: "o1", name: "High", color: "RED", description: "" },
          { name: "Medium", color: "YELLOW", description: "" },
        ],
        expectedOptionIds: ["o1", "o2"],
        removeOptionIds: ["o2"],
      },
      removedNames: ["Low"],
    });
  });

  it("refuses duplicate names and an empty list", () => {
    const dup = [...optionRows(select), { id: null, name: "high", color: "RED", description: "", removed: false }];
    expect(buildOptionEdit(select, dup)).toMatch(/Two options/);
    expect(buildOptionEdit(select, optionRows(select).map((r) => ({ ...r, removed: true })))).toMatch(/at least one/);
  });
});

describe("iterations", () => {
  it("edits only the iterations that are not completed, and names removals", () => {
    const rows = iterationRows(sprint);
    expect(rows.map((r) => r.id)).toEqual(["i1"]);
    rows.push(nextIterationRow(sprint, rows, "2026-12-04"));
    expect(rows[1]).toEqual({ id: null, title: "Iteration 3", startDate: "2026-11-30", duration: "14", removed: false });
    rows[0]!.removed = true;
    expect(buildIterationEdit(sprint, rows)).toEqual({
      request: {
        iterations: [{ title: "Iteration 3", startDate: "2026-11-30", duration: 14 }],
        expectedIterationIds: ["i0", "i1"],
        removeIterationIds: ["i1"],
      },
      removedNames: ["Sprint 1"],
    });
  });

  it("refuses rows without a title, a date, or a length from 1 to 90 days", () => {
    const row = { id: null, title: "X", startDate: "2026-12-01", duration: "14", removed: false };
    expect(buildIterationEdit(sprint, [{ ...row, title: " " }])).toMatch(/title/);
    expect(buildIterationEdit(sprint, [{ ...row, startDate: "" }])).toMatch(/start date/);
    expect(buildIterationEdit(sprint, [{ ...row, duration: "91" }])).toMatch(/1 to 90/);
  });

  it("starts the first iteration of an empty field today", () => {
    const empty: FieldForEdit = { ...sprint, iterations: [], defaultDuration: 7 };
    expect(nextIterationRow(empty, [], "2026-12-04")).toEqual({ id: null, title: "Iteration 1", startDate: "2026-12-04", duration: "7", removed: false });
  });
});
