import { describe, expect, it } from "vitest";
import { FieldConflictError, planIterationEdit, planOptionEdit, type FieldForEdit } from "./field-edit";
import { ProjectGateway } from "./gateway";
import { fakeGql } from "./testing";
import { InvalidInputError, NotFoundError } from "./types";

const select: FieldForEdit = {
  id: "F1",
  name: "Priority",
  dataType: "SINGLE_SELECT",
  projectId: "P1",
  options: [
    { id: "o1", name: "High", color: "RED", description: "" },
    { id: "o2", name: "Low", color: "GRAY", description: "Later" },
  ],
};

const sprints: FieldForEdit = {
  id: "F2",
  name: "Sprint",
  dataType: "ITERATION",
  projectId: "P1",
  defaultDuration: 14,
  iterations: [
    { id: "i0", title: "Sprint 0", startDate: "2026-11-02", duration: 14, completed: true },
    { id: "i1", title: "Sprint 1", startDate: "2026-11-16", duration: 14, completed: false },
    { id: "i2", title: "Sprint 2", startDate: "2026-11-30", duration: 14, completed: false },
  ],
};

describe("planOptionEdit (D21)", () => {
  it("keeps ids on existing options, adds new ones without, and trims", () => {
    const plan = planOptionEdit(select, {
      options: [
        { id: "o1", name: " Urgent ", color: "RED" },
        { id: "o2", name: "Low", color: "GRAY", description: "Later" },
        { name: "Medium", color: "YELLOW" },
      ],
      expectedOptionIds: ["o1", "o2"],
      removeOptionIds: [],
    });
    expect(plan.options).toEqual([
      { id: "o1", name: "Urgent", color: "RED", description: "" },
      { id: "o2", name: "Low", color: "GRAY", description: "Later" },
      { name: "Medium", color: "YELLOW", description: "" },
    ]);
    expect(plan.removed).toEqual([]);
  });

  it("refuses to drop an option that was not named for removal, and removes one that was", () => {
    const keepHigh = { options: [{ id: "o1", name: "High", color: "RED" }], expectedOptionIds: ["o1", "o2"] };
    expect(() => planOptionEdit(select, { ...keepHigh, removeOptionIds: [] })).toThrow(/removes the option "Low"/);
    expect(planOptionEdit(select, { ...keepHigh, removeOptionIds: ["o2"] }).removed).toEqual(["o2"]);
    expect(() => planOptionEdit(select, { ...keepHigh, removeOptionIds: ["o1", "o2"] })).toThrow(/still in the list/);
  });

  it("answers a conflict when the field changed since the client read it", () => {
    expect(() =>
      planOptionEdit(select, { options: [{ id: "o1", name: "High", color: "RED" }], expectedOptionIds: ["o1"], removeOptionIds: [] }),
    ).toThrow(FieldConflictError);
  });

  it("refuses duplicate names, unknown ids and colours, and an empty list", () => {
    const base = { expectedOptionIds: ["o1", "o2"], removeOptionIds: ["o1", "o2"] };
    expect(() => planOptionEdit(select, { ...base, options: [{ name: "A", color: "RED" }, { name: "a", color: "BLUE" }] })).toThrow(/Two options/);
    expect(() => planOptionEdit(select, { ...base, options: [{ id: "zz", name: "A", color: "RED" }] })).toThrow(/not one of/);
    expect(() => planOptionEdit(select, { ...base, options: [{ name: "A", color: "TEAL" }] })).toThrow(/colour/);
    expect(() => planOptionEdit(select, { ...base, options: [] })).toThrow(/at least one/);
    expect(() => planOptionEdit(sprints, { ...base, options: [{ name: "A", color: "RED" }] })).toThrow(InvalidInputError);
  });
});

describe("planIterationEdit (D47)", () => {
  const expected = ["i0", "i1", "i2"];

  it("adds an iteration after the last, keeps completed ones unchanged, and sends them in date order", () => {
    const plan = planIterationEdit(sprints, {
      iterations: [
        { id: "i2", title: "Sprint 2", startDate: "2026-11-30", duration: 14 },
        { id: "i1", title: "Sprint 1 (planning)", startDate: "2026-11-16", duration: 14 },
        { title: "Sprint 3", startDate: "2026-12-14", duration: 7 },
      ],
      expectedIterationIds: expected,
      removeIterationIds: [],
    });
    expect(plan.configuration).toEqual({
      startDate: "2026-11-02",
      duration: 14,
      iterations: [
        { id: "i0", title: "Sprint 0", startDate: "2026-11-02", duration: 14 },
        { id: "i1", title: "Sprint 1 (planning)", startDate: "2026-11-16", duration: 14 },
        { id: "i2", title: "Sprint 2", startDate: "2026-11-30", duration: 14 },
        { title: "Sprint 3", startDate: "2026-12-14", duration: 7 },
      ],
    });
  });

  it("removes only iterations named for removal, and never a completed one", () => {
    const onlyOne = { iterations: [{ id: "i1", title: "Sprint 1", startDate: "2026-11-16", duration: 14 }], expectedIterationIds: expected };
    expect(() => planIterationEdit(sprints, { ...onlyOne, removeIterationIds: [] })).toThrow(/removes the iteration "Sprint 2"/);
    expect(planIterationEdit(sprints, { ...onlyOne, removeIterationIds: ["i2"] }).removed).toEqual(["i2"]);
    expect(() => planIterationEdit(sprints, { ...onlyOne, removeIterationIds: ["i2", "i0"] })).toThrow(/completed iteration cannot be removed/);
    expect(() =>
      planIterationEdit(sprints, {
        iterations: [{ id: "i0", title: "Rewritten", startDate: "2026-11-02", duration: 14 }],
        expectedIterationIds: expected,
        removeIterationIds: ["i1", "i2"],
      }),
    ).toThrow(/completed iteration cannot be changed/);
  });

  it("refuses overlaps, bad dates and lengths, and a stale list", () => {
    const req = (iterations: { id?: string; title: string; startDate: string; duration: number }[]) => ({
      iterations,
      expectedIterationIds: expected,
      removeIterationIds: ["i1", "i2"],
    });
    expect(() => planIterationEdit(sprints, req([{ title: "Early", startDate: "2026-11-10", duration: 7 }]))).toThrow(/starts before "Sprint 0" ends/);
    expect(() => planIterationEdit(sprints, req([{ title: "X", startDate: "2026-02-30", duration: 7 }]))).toThrow(/real date/);
    expect(() => planIterationEdit(sprints, req([{ title: "X", startDate: "2027-01-04", duration: 91 }]))).toThrow(/1 to 90/);
    expect(() => planIterationEdit(sprints, { ...req([]), expectedIterationIds: ["i1", "i2"] })).toThrow(FieldConflictError);
  });
});

describe("ProjectGateway field edits", () => {
  const rawSelect = {
    id: "F1",
    name: "Priority",
    dataType: "SINGLE_SELECT",
    isIssueField: false,
    project: { id: "P1" },
    options: [
      { id: "o1", name: "High", color: "RED", description: "" },
      { id: "o2", name: "Low", color: "GRAY", description: "Later" },
    ],
  };

  it("reads the field fresh, then sends the planned options under the key for its type", async () => {
    const { fn, calls } = fakeGql({
      FieldForEdit: [{ node: rawSelect }, { node: { ...rawSelect, dataType: "MULTI_SELECT" } }],
      UpdateFieldOptions: [{ updateProjectV2Field: { projectV2Field: { id: "F1" } } }, { updateProjectV2Field: { projectV2Field: { id: "F1" } } }],
    });
    const gw = new ProjectGateway(fn);
    const req = { options: [{ id: "o1", name: "High", color: "RED" }], expectedOptionIds: ["o1", "o2"], removeOptionIds: ["o2"] };
    expect(await gw.updateFieldOptions("P1", "F1", req)).toEqual({ removed: ["o2"] });
    await gw.updateFieldOptions("P1", "F1", req);
    expect(calls.map((c) => c.op)).toEqual(["FieldForEdit", "UpdateFieldOptions", "FieldForEdit", "UpdateFieldOptions"]);
    expect(calls[1]?.vars).toEqual({ fieldId: "F1", singleSelectOptions: [{ id: "o1", name: "High", color: "RED", description: "" }] });
    expect(calls[3]?.vars).toEqual({ fieldId: "F1", multiSelectOptions: [{ id: "o1", name: "High", color: "RED", description: "" }] });
  });

  it("treats a field in another project as not found, and refuses organisation issue fields, before any write", async () => {
    const { fn, calls } = fakeGql({
      FieldForEdit: [{ node: { ...rawSelect, project: { id: "P2" } } }, { node: { ...rawSelect, isIssueField: true } }, { node: null }],
    });
    const gw = new ProjectGateway(fn);
    const req = { options: [{ id: "o1", name: "High", color: "RED" }], expectedOptionIds: ["o1", "o2"], removeOptionIds: ["o2"] };
    await expect(gw.updateFieldOptions("P1", "F1", req)).rejects.toBeInstanceOf(NotFoundError);
    await expect(gw.updateFieldOptions("P1", "F1", req)).rejects.toThrow(/issue fields/);
    await expect(gw.getFieldForEdit("P1", "F1")).rejects.toBeInstanceOf(NotFoundError);
    expect(calls.every((c) => c.op === "FieldForEdit")).toBe(true);
  });

  it("maps iterations with completed ones first and sends the configuration", async () => {
    const it0 = { id: "i0", title: "Sprint 0", startDate: "2026-11-02", duration: 14 };
    const it1 = { id: "i1", title: "Sprint 1", startDate: "2026-11-16", duration: 14 };
    const { fn, calls } = fakeGql({
      FieldForEdit: [
        {
          node: {
            id: "F2",
            name: "Sprint",
            dataType: "ITERATION",
            isIssueField: false,
            project: { id: "P1" },
            configuration: { duration: 14, iterations: [it1], completedIterations: [it0] },
          },
        },
      ],
      UpdateFieldIterations: [{ updateProjectV2Field: { projectV2Field: { id: "F2" } } }],
    });
    const gw = new ProjectGateway(fn);
    await gw.updateFieldIterations("P1", "F2", {
      iterations: [it1, { title: "Sprint 2", startDate: "2026-11-30", duration: 14 }],
      expectedIterationIds: ["i0", "i1"],
      removeIterationIds: [],
    });
    expect(calls[1]?.vars).toEqual({
      fieldId: "F2",
      iterationConfiguration: { startDate: "2026-11-02", duration: 14, iterations: [it0, it1, { title: "Sprint 2", startDate: "2026-11-30", duration: 14 }] },
    });
  });
});
