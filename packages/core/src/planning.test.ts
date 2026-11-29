import { describe, expect, it } from "vitest";
import { cycleStats, iterationBuckets, throughputByWeek, wipByStatus } from "./planning";
import type { FieldValue, Project, ProjectItem } from "./types";

const DAY = 86_400_000;
const ITER = "PVTIF_iter";
const EST = "PVTF_estimate";

const iterField = (id: string, name: string, startDate: string, duration: number) => ({ id, title: name, startDate, duration });

function iterValue(iterationId: string | null): FieldValue {
  return { fieldId: ITER, name: "Iteration", dataType: "ITERATION", value: iterationId, display: iterationId ?? "" };
}

function estimate(n: number | null): FieldValue {
  return { fieldId: EST, name: "Estimate", dataType: "NUMBER", value: n, display: n == null ? "" : String(n) };
}

function item(id: string, opts: { iteration?: string | null; est?: number | null; status?: string | null }): ProjectItem {
  const fields: FieldValue[] = [];
  if (opts.iteration !== undefined) fields.push(iterValue(opts.iteration));
  if (opts.est !== undefined) fields.push(estimate(opts.est));
  return {
    id,
    status: opts.status ? { id: `opt-${opts.status}`, name: opts.status } : null,
    content: { type: "REDACTED" },
    assignees: [],
    fields,
  };
}

const project: Project = {
  id: "PVT_1",
  number: 1,
  title: "Roadmap",
  url: "https://github.com/orgs/o/projects/1",
  closed: false,
  public: false,
  owner: "o",
  status: {
    id: "PVTSSF_status",
    options: [
      { id: "opt-Todo", name: "Todo" },
      { id: "opt-Doing", name: "In progress" },
      { id: "opt-Done", name: "Done" },
    ],
  },
  fields: [
    {
      id: ITER,
      name: "Iteration",
      dataType: "ITERATION",
      // Deliberately out of date order, so the sort is tested.
      iterations: [iterField("it2", "Sprint 2", "2026-11-09", 14), iterField("it1", "Sprint 1", "2026-10-26", 14), iterField("it3", "Sprint 3", "2026-11-23", 14)],
    },
    { id: EST, name: "Estimate", dataType: "NUMBER" },
  ],
  items: [
    item("a", { iteration: "it1", est: 3 }),
    item("b", { iteration: "it1", est: 5 }),
    item("c", { iteration: "it2", est: 2 }),
    item("d", { iteration: null }),
    item("e", { iteration: "deleted-iteration", est: 1 }),
  ],
};

describe("iterationBuckets", () => {
  it("orders iterations by start date, counts items and estimates, and adds an unscheduled bucket", () => {
    const buckets = iterationBuckets(project, { iterationFieldId: ITER, estimateFieldId: EST, today: "2026-11-15" });
    expect(buckets).toEqual([
      { iterationId: "it1", title: "Sprint 1", startDate: "2026-10-26", durationDays: 14, items: 2, estimateTotal: 8, completed: true },
      { iterationId: "it2", title: "Sprint 2", startDate: "2026-11-09", durationDays: 14, items: 1, estimateTotal: 2, completed: false },
      { iterationId: "it3", title: "Sprint 3", startDate: "2026-11-23", durationDays: 14, items: 0, estimateTotal: 0, completed: false },
      { iterationId: null, title: "No iteration", startDate: null, durationDays: null, items: 2, estimateTotal: 1, completed: false },
    ]);
  });

  it("treats an iteration as completed from its exclusive end day, and reports no estimate without an estimate field", () => {
    const buckets = iterationBuckets(project, { iterationFieldId: ITER, today: "2026-11-09T12:00:00Z" });
    expect(buckets.find((b) => b.iterationId === "it1")?.completed).toBe(true);
    expect(buckets.find((b) => b.iterationId === "it2")?.completed).toBe(false);
    expect(buckets.every((b) => b.estimateTotal === null)).toBe(true);
  });

  it("returns only the unscheduled bucket when the field has no iterations", () => {
    const bare: Project = { ...project, fields: [], items: [item("x", { iteration: null })] };
    expect(iterationBuckets(bare, { iterationFieldId: ITER, today: "2026-11-15" })).toEqual([
      { iterationId: null, title: "No iteration", startDate: null, durationDays: null, items: 1, estimateTotal: null, completed: false },
    ]);
  });
});

describe("cycleStats", () => {
  const sample = (days: number, startMs = Date.UTC(2026, 10, 1)) => ({
    startedAt: new Date(startMs).toISOString(),
    endedAt: new Date(startMs + days * DAY).toISOString(),
  });

  it("gives the median and the nearest-rank 85th percentile of a fixed sample", () => {
    expect(cycleStats([1, 2, 3, 4, 10].map((d) => sample(d)))).toEqual({ count: 5, medianDays: 3, p85Days: 10 });
  });

  it("averages the two middle samples for an even count", () => {
    expect(cycleStats([4, 1, 3, 2].map((d) => sample(d)))).toEqual({ count: 4, medianDays: 2.5, p85Days: 4 });
  });

  it("returns nulls for no samples", () => {
    expect(cycleStats([])).toEqual({ count: 0, medianDays: null, p85Days: null });
  });

  it("leaves out samples that end before they start or do not parse", () => {
    const stats = cycleStats([
      { startedAt: "2026-11-05T00:00:00Z", endedAt: "2026-11-01T00:00:00Z" },
      { startedAt: "not-a-date", endedAt: "2026-11-01T00:00:00Z" },
      { startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-03T00:00:00Z" },
    ]);
    expect(stats).toEqual({ count: 1, medianDays: 2, p85Days: 2 });
  });

  it("rounds to one decimal place", () => {
    expect(cycleStats([sample(0.5), sample(0.04)]).medianDays).toBe(0.3);
  });
});

describe("throughputByWeek", () => {
  it("counts ends per Monday-start week, keeps empty weeks, and includes only [since, until)", () => {
    const ends = [
      "2026-11-05T09:00:00Z", // week of 11-02 (Thursday)
      "2026-11-08T23:59:59Z", // week of 11-02 (Sunday)
      "2026-11-09T00:00:00Z", // week of 11-09
      "2026-11-20T12:00:00Z", // week of 11-16
      "2026-11-23T00:00:00Z", // at until: excluded
      "2026-11-02T09:00:00Z", // before since (Wednesday 11-04): excluded
      "2026-10-31T10:00:00Z", // before since: excluded
    ];
    // since is a Wednesday, so its week starts on the Monday 2026-11-02.
    expect(throughputByWeek(ends, "2026-11-04T00:00:00Z", "2026-11-23T00:00:00Z")).toEqual([
      { weekStart: "2026-11-02", count: 2 },
      { weekStart: "2026-11-09", count: 1 },
      { weekStart: "2026-11-16", count: 1 },
    ]);
  });

  it("keeps a week with no ends as zero", () => {
    expect(throughputByWeek(["2026-11-17T00:00:00Z"], "2026-11-02T00:00:00Z", "2026-11-16T00:00:00Z")).toEqual([
      { weekStart: "2026-11-02", count: 0 },
      { weekStart: "2026-11-09", count: 0 },
    ]);
  });

  it("returns nothing for an empty or reversed range", () => {
    expect(throughputByWeek(["2026-11-02T00:00:00Z"], "2026-11-09T00:00:00Z", "2026-11-02T00:00:00Z")).toEqual([]);
    expect(throughputByWeek(["2026-11-02T00:00:00Z"], "2026-11-02T00:00:00Z", "2026-11-02T00:00:00Z")).toEqual([]);
  });
});

describe("wipByStatus", () => {
  it("counts items per status in option order, keeps zero counts, and adds unknown and unset statuses", () => {
    const wip: Project = {
      ...project,
      items: [
        item("1", { status: "Todo" }),
        item("2", { status: "Todo" }),
        item("3", { status: "Done" }),
        item("4", { status: null }),
        item("5", { status: "Blocked" }),
      ],
    };
    expect(wipByStatus(wip)).toEqual([
      { status: "Todo", count: 2 },
      { status: "In progress", count: 0 },
      { status: "Done", count: 1 },
      { status: "Blocked", count: 1 },
      { status: "No status", count: 1 },
    ]);
  });

  it("omits the unset bucket when every item has a status", () => {
    const wip: Project = { ...project, items: [item("1", { status: "In progress" })] };
    expect(wipByStatus(wip)).toEqual([
      { status: "Todo", count: 0 },
      { status: "In progress", count: 1 },
      { status: "Done", count: 0 },
    ]);
  });
});
