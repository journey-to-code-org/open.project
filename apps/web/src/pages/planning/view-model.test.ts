import type { FieldValue, Project, ProjectItem } from "@open-project/core";
import type { SprintLane } from "./view-model";
import { describe, expect, it } from "vitest";
import {
  addDays,
  barPercent,
  defaultWindow,
  estimateOf,
  formatDays,
  isRealDate,
  iterationFields,
  laneFinished,
  laneMoves,
  laneTotals,
  moveAction,
  numberFields,
  pickField,
  previewIterations,
  sprintLanes,
  staleIterationTitle,
  throughputSummary,
  todayYmd,
  validateIterationSetup,
  validateWindow,
} from "./view-model";

const ITER = "PVTIF_iter";
const EST = "PVTF_est";

function fv(fieldId: string, dataType: string, value: string | number | null, display = value === null ? "" : String(value)): FieldValue {
  return { fieldId, name: fieldId, dataType, value, display };
}

function item(id: string, iteration?: string, estimate?: number, iterationTitle?: string): ProjectItem {
  const fields: FieldValue[] = [];
  if (iteration !== undefined) fields.push(fv(ITER, "ITERATION", iteration, iterationTitle ?? iteration));
  if (estimate !== undefined) fields.push(fv(EST, "NUMBER", estimate));
  return { id, status: null, content: { type: "DRAFT_ISSUE", id: `DI_${id}`, title: `Item ${id}`, body: "" }, assignees: [], fields };
}

function project(items: ProjectItem[]): Project {
  return {
    id: "PVT_1",
    number: 1,
    title: "Board",
    url: "u",
    closed: false,
    public: false,
    owner: "o",
    status: null,
    fields: [
      { id: "PVTF_title", name: "Title", dataType: "TITLE" },
      {
        id: ITER,
        name: "Sprint",
        dataType: "ITERATION",
        iterations: [
          { id: "it-2", title: "Iteration 2", startDate: "2026-01-19", duration: 14 },
          { id: "it-1", title: "Iteration 1", startDate: "2026-01-05", duration: 14 },
        ],
      },
      { id: "PVTIF_other", name: "Release train", dataType: "ITERATION", iterations: [] },
      { id: EST, name: "Estimate", dataType: "NUMBER" },
    ],
    items,
  };
}

const items = [item("a", "it-1", 3), item("b", "it-1", 2), item("c", "it-2"), item("d", undefined, 5), item("e", "it-done", 1, "Iteration 0")];

describe("sprintLanes", () => {
  it("puts every item in exactly one lane, so lane counts equal bucket counts and add up to the item count", () => {
    const lanes = sprintLanes(project(items), { iterationFieldId: ITER, estimateFieldId: EST, today: "2026-01-10" });
    expect(lanes.map((l) => l.key)).toEqual(["it-1", "it-2", "unscheduled"]);
    for (const lane of lanes) expect(lane.items.length).toBe(lane.bucket.items);
    expect(lanes.flatMap((l) => l.items.map((i) => i.id)).sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(laneTotals(lanes)).toEqual({ items: 5, estimate: 11 });
  });

  it("sums the estimate field per lane and leaves totals null without one", () => {
    const withEstimate = sprintLanes(project(items), { iterationFieldId: ITER, estimateFieldId: EST, today: "2026-01-10" });
    expect(withEstimate.map((l) => l.bucket.estimateTotal)).toEqual([5, 0, 6]);
    const without = sprintLanes(project(items), { iterationFieldId: ITER, today: "2026-01-10" });
    expect(without.every((l) => l.bucket.estimateTotal === null)).toBe(true);
    expect(laneTotals(without)).toEqual({ items: 5, estimate: null });
  });

  it("marks the current iteration and gives each lane its last day", () => {
    const lanes = sprintLanes(project(items), { iterationFieldId: ITER, today: "2026-01-18" });
    expect(lanes.map((l) => l.current)).toEqual([true, false, false]);
    expect(lanes.map((l) => l.lastDay)).toEqual(["2026-01-18", "2026-02-01", null]);
    const next = sprintLanes(project(items), { iterationFieldId: ITER, today: "2026-01-19" });
    expect(next.map((l) => l.current)).toEqual([false, true, false]);
    expect(next[0]!.bucket.completed).toBe(true);
  });

  it("gives an empty board one empty unscheduled lane", () => {
    const lanes = sprintLanes({ ...project([]), fields: [] }, { iterationFieldId: ITER, today: "2026-01-10" });
    expect(lanes).toHaveLength(1);
    expect(lanes[0]!.items).toEqual([]);
    expect(laneTotals(lanes)).toEqual({ items: 0, estimate: null });
  });

  it("names the old iteration of an item whose iteration the field no longer lists", () => {
    const known = new Set(["it-1", "it-2"]);
    expect(staleIterationTitle(items[4]!, ITER, known)).toBe("Iteration 0");
    expect(staleIterationTitle(items[0]!, ITER, known)).toBeNull();
    expect(staleIterationTitle(items[3]!, ITER, known)).toBeNull();
  });
});

describe("fields", () => {
  it("lists iteration and number fields and picks a valid one", () => {
    const p = project(items);
    expect(iterationFields(p).map((f) => f.id)).toEqual([ITER, "PVTIF_other"]);
    expect(numberFields(p).map((f) => f.id)).toEqual([EST]);
    expect(pickField(iterationFields(p), "PVTIF_other")).toBe("PVTIF_other");
    expect(pickField(iterationFields(p), "PVTF_gone")).toBe(ITER);
    expect(pickField([], ITER)).toBeNull();
    expect(estimateOf(items[0]!, EST)).toBe(3);
    expect(estimateOf(items[2]!, EST)).toBeNull();
    expect(estimateOf(items[0]!, null)).toBeNull();
  });
});

describe("moveAction", () => {
  it("sets an iteration, clears for unscheduled, and does nothing for the same lane", () => {
    expect(moveAction(null, "it-1")).toEqual({ kind: "set", iterationId: "it-1" });
    expect(moveAction("it-1", "it-2")).toEqual({ kind: "set", iterationId: "it-2" });
    expect(moveAction("it-1", null)).toEqual({ kind: "clear" });
    expect(moveAction("it-1", "it-1")).toEqual({ kind: "none" });
    expect(moveAction(null, null)).toEqual({ kind: "none" });
  });
});

describe("validateIterationSetup", () => {
  const form = { name: "Sprint", startDate: "2026-01-05", durationDays: "14", count: "6" };

  it("accepts the bounds and returns numbers", () => {
    expect(validateIterationSetup(form)).toEqual({ ok: true, value: { name: "Sprint", startDate: "2026-01-05", durationDays: 14, count: 6 } });
    expect(validateIterationSetup({ ...form, durationDays: "1", count: "1" }).ok).toBe(true);
    expect(validateIterationSetup({ ...form, durationDays: "90", count: "50" }).ok).toBe(true);
  });

  it.each([
    ["durationDays", "0"],
    ["durationDays", "91"],
    ["durationDays", "1.5"],
    ["durationDays", ""],
    ["count", "0"],
    ["count", "51"],
    ["count", "-1"],
    ["startDate", "2026-02-30"],
    ["startDate", "2026-1-5"],
    ["name", "   "],
    ["name", "x".repeat(51)],
  ])("refuses %s = %j", (key, v) => {
    const r = validateIterationSetup({ ...form, [key]: v });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors)).toEqual([key]);
  });

  it("previews back-to-back iterations named as the gateway names them", () => {
    expect(previewIterations("2026-01-05", 14, 3)).toEqual([
      { title: "Iteration 1", startDate: "2026-01-05", lastDay: "2026-01-18" },
      { title: "Iteration 2", startDate: "2026-01-19", lastDay: "2026-02-01" },
      { title: "Iteration 3", startDate: "2026-02-02", lastDay: "2026-02-15" },
    ]);
  });
});

describe("analytics helpers", () => {
  it("never divides by zero for an empty window", () => {
    expect(throughputSummary([])).toEqual({ total: 0, max: 0, perWeek: 0 });
    expect(throughputSummary([{ count: 0 }, { count: 0 }])).toEqual({ total: 0, max: 0, perWeek: 0 });
    expect(barPercent(0, 0)).toBe(0);
    expect(barPercent(3, 0)).toBe(0);
    expect(Number.isNaN(barPercent(0, 0))).toBe(false);
  });

  it("scales bars and averages weeks", () => {
    expect(throughputSummary([{ count: 1 }, { count: 4 }, { count: 2 }])).toEqual({ total: 7, max: 4, perWeek: 2.3 });
    expect(barPercent(2, 4)).toBe(50);
    expect(barPercent(4, 4)).toBe(100);
  });

  it("validates the window as the server does", () => {
    expect(validateWindow("2026-03-01", "2026-03-01")).toBeNull();
    expect(validateWindow("2025-01-01", "2026-01-01")).toBeNull();
    expect(validateWindow("2025-01-01", "2026-01-02")).toMatch(/366/);
    expect(validateWindow("2026-03-02", "2026-03-01")).toMatch(/on or after/);
    expect(validateWindow("2026-02-30", "2026-03-01")).toMatch(/YYYY-MM-DD/);
  });

  it("defaults to the last twelve weeks, both ends included", () => {
    const w = defaultWindow("2026-03-31");
    expect(w).toEqual({ since: "2026-01-07", until: "2026-03-31" });
    expect(validateWindow(w.since, w.until)).toBeNull();
  });

  it("formats days and dates", () => {
    expect(formatDays(null)).toBe("No data");
    expect(formatDays(1)).toBe("1 day");
    expect(formatDays(2.5)).toBe("2.5 days");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(isRealDate("2028-02-29")).toBe(true);
    expect(todayYmd(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
  });
});

describe("laneFinished", () => {
  const linked = (type: "ISSUE" | "PULL_REQUEST", state: string, mergedAt: string | null = null): ProjectItem => ({
    id: `${type}-${state}`,
    status: null,
    content: { type, id: "C", number: 1, title: "t", url: "u", state, repository: "o/r", mergedAt },
    assignees: [],
    fields: [],
  });
  const draft: ProjectItem = { id: "d", status: null, content: { type: "DRAFT_ISSUE", id: "D", title: "t", body: "" }, assignees: [], fields: [] };

  it("counts closed issues and merged pull requests, as Analytics does", () => {
    const items = [linked("ISSUE", "CLOSED"), linked("ISSUE", "OPEN"), linked("PULL_REQUEST", "MERGED"), linked("PULL_REQUEST", "CLOSED"), draft];
    expect(laneFinished(items)).toBe(2);
  });

  it("counts a pull request with a merge time even when its state is read as closed", () => {
    expect(laneFinished([linked("PULL_REQUEST", "CLOSED", "2026-12-01T00:00:00Z")])).toBe(1);
  });
});

describe("laneMoves", () => {
  const lane = (key: string, iterationId: string | null, title: string, completed = false): SprintLane => ({
    key,
    bucket: { iterationId, title, startDate: null, durationDays: null, items: 0, estimateTotal: null, completed },
    items: [],
    current: false,
    lastDay: null,
  });
  const lanes = [lane("it1", "it1", "Sprint 1", true), lane("it2", "it2", "Sprint 2"), lane("unscheduled", null, "No iteration")];

  it("offers every other lane, says completed, and clears the iteration for No iteration", () => {
    expect(laneMoves(lanes, lanes[1]!)).toEqual([
      { value: "it1", label: "Move to Sprint 1 (completed)", to: "it1" },
      { value: "unscheduled", label: "Remove from its iteration", to: null },
    ]);
  });

  it("offers the iterations to an unscheduled item", () => {
    expect(laneMoves(lanes, lanes[2]!).map((m) => m.to)).toEqual(["it1", "it2"]);
  });
});
