import type { MilestoneInfo } from "@open-project/core";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ISSUE_FILTER,
  dueDateInput,
  formatIssueFilter,
  hashQuery,
  invalidates,
  isValidDueDate,
  issueFilterToApi,
  milestoneForm,
  milestonePatch,
  milestoneProgress,
  normaliseLabelColor,
  parseIssueFilter,
  parseIssueNumber,
  publicWriteDecision,
  sameIdSet,
  subIssueProgress,
  toggleId,
  writesAllowed,
} from "./view-model";

describe("issue filter to query mapping", () => {
  it("reads the query from the hash", () => {
    expect(hashQuery("#/repos/o/r/issues?state=closed&label=bug")).toBe("state=closed&label=bug");
    expect(hashQuery("#/repos/o/r/issues")).toBe("");
  });

  it("defaults to open issues with no other filter", () => {
    expect(parseIssueFilter("")).toEqual(DEFAULT_ISSUE_FILTER);
    expect(formatIssueFilter(DEFAULT_ISSUE_FILTER)).toBe("");
  });

  it("round-trips every filter through the URL", () => {
    const filter = { state: "closed" as const, label: "good first issue", milestone: 3, assignee: "amy-b" };
    const text = formatIssueFilter(filter);
    expect(text).toBe("state=closed&label=good+first+issue&milestone=3&assignee=amy-b");
    expect(parseIssueFilter(text)).toEqual(filter);
  });

  it("drops malformed values instead of sending them", () => {
    expect(parseIssueFilter("state=later&milestone=0&assignee=bad%20login")).toEqual(DEFAULT_ISSUE_FILTER);
    expect(parseIssueFilter("milestone=-1").milestone).toBeNull();
    expect(parseIssueFilter("milestone=99999999999").milestone).toBeNull();
    expect(parseIssueFilter("assignee=@amy").assignee).toBe("amy");
  });

  it("maps the filter to the API filter: one state list, labels as a list, milestone as a string", () => {
    expect(issueFilterToApi({ state: "open", label: "bug", milestone: 4, assignee: "amy" }, "CUR")).toEqual({
      states: ["OPEN"],
      labels: ["bug"],
      milestoneNumber: "4",
      assignee: "amy",
      cursor: "CUR",
    });
    expect(issueFilterToApi({ ...DEFAULT_ISSUE_FILTER, state: "all" }, null)).toEqual({ states: ["OPEN", "CLOSED"] });
    expect(issueFilterToApi({ ...DEFAULT_ISSUE_FILTER, state: "closed" }, null)).toEqual({ states: ["CLOSED"] });
  });
});

describe("public-visibility decision", () => {
  it("a public repository warns, needs the confirm step and sends visibilityConfirm PUBLIC", () => {
    expect(publicWriteDecision("PUBLIC")).toEqual({ showWarning: true, canConfirm: true, visibilityConfirm: "PUBLIC", needsConfirmStep: true });
  });

  it("unknown visibility warns and blocks the write until it loads", () => {
    const d = publicWriteDecision(null);
    expect(d.canConfirm).toBe(false);
    expect(d.needsConfirmStep).toBe(true);
    expect(d.visibilityConfirm).toBeUndefined();
  });

  it("private and internal repositories write directly with no confirm value", () => {
    for (const v of ["PRIVATE", "INTERNAL"] as const) {
      expect(publicWriteDecision(v)).toEqual({ showWarning: false, canConfirm: true, visibilityConfirm: undefined, needsConfirmStep: false });
    }
  });
});

describe("write policy", () => {
  it("hides label and milestone writes that REPO_GATES denies", () => {
    expect(writesAllowed(["labels", "milestones"], "labels")).toBe(false);
    expect(writesAllowed(["labels"], "milestones")).toBe(true);
    expect(writesAllowed(undefined, "labels")).toBe(true);
  });
});

describe("labels", () => {
  it("accepts six hex digits with or without #, in lower case", () => {
    expect(normaliseLabelColor("#D73A4A")).toBe("d73a4a");
    expect(normaliseLabelColor(" a2eeef ")).toBe("a2eeef");
  });

  it("refuses short, long and non-hex colours", () => {
    for (const bad of ["fff", "#fffffff", "zzzzzz", "", "12345g"]) expect(normaliseLabelColor(bad)).toBeNull();
  });

  it("toggles ids and compares sets", () => {
    expect(toggleId(["a", "b"], "a")).toEqual(["b"]);
    expect(toggleId(["b"], "a")).toEqual(["b", "a"]);
    expect(sameIdSet(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameIdSet(["a"], ["a", "b"])).toBe(false);
  });
});

describe("milestones", () => {
  const m: MilestoneInfo = {
    id: "MI_1",
    number: 1,
    title: "v1",
    state: "OPEN",
    dueOn: "2026-12-01T00:00:00Z",
    description: null,
    openIssues: 1,
    closedIssues: 3,
  };

  it("shows the due date as the UTC calendar date", () => {
    expect(dueDateInput("2026-12-01T00:00:00Z")).toBe("2026-12-01");
    expect(dueDateInput(null)).toBe("");
  });

  it("validates YYYY-MM-DD dates, and an empty date is allowed", () => {
    expect(isValidDueDate("2026-02-28")).toBe(true);
    expect(isValidDueDate("")).toBe(true);
    for (const bad of ["2026-02-30", "2026-13-01", "12/01/2026", "2026-1-1"]) expect(isValidDueDate(bad)).toBe(false);
  });

  it("patches only what changed, and a cleared due date is null", () => {
    expect(milestonePatch(m, milestoneForm(m))).toBeNull();
    expect(milestonePatch(m, { ...milestoneForm(m), dueOn: "" })).toEqual({ dueOn: null });
    expect(milestonePatch(m, { ...milestoneForm(m), title: " v2 ", state: "closed" })).toEqual({ title: "v2", state: "closed" });
  });

  it("reports progress, and none for an empty milestone", () => {
    expect(milestoneProgress(m)).toEqual({ percent: 75, text: "3 of 4 closed" });
    expect(milestoneProgress({ openIssues: 0, closedIssues: 0 })).toBeNull();
  });
});

describe("sub-issues and numbers", () => {
  it("states the completed count", () => {
    expect(subIssueProgress(2, 5)).toBe("2 of 5 sub-issues completed");
    expect(subIssueProgress(0, 0)).toBeNull();
  });

  it("parses typed issue numbers", () => {
    expect(parseIssueNumber("#12")).toBe(12);
    expect(parseIssueNumber(" 7 ")).toBe(7);
    for (const bad of ["0", "-1", "abc", "", "1.5"]) expect(parseIssueNumber(bad)).toBeNull();
  });
});

describe("live invalidations", () => {
  it("refetches the issue list on issue, sub-issue, label and milestone events, and on reconnect", () => {
    for (const kind of ["issue.closed", "sub_issue.sub_issue_added", "label.edited", "milestone.created", "reconnect"]) {
      expect(invalidates(kind, "issues")).toBe(true);
    }
    expect(invalidates("pull_request.opened", "issues")).toBe(false);
  });

  it("refetches labels only on label events", () => {
    expect(invalidates("label.created", "labels")).toBe(true);
    expect(invalidates("issue.closed", "labels")).toBe(false);
  });
});
