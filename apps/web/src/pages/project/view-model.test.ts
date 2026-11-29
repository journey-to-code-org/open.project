import type { Project, ProjectField, ProjectItem } from "@open-project/core";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_VIEW,
  NONE,
  assigneeChange,
  buildFieldChange,
  dropPosition,
  editableFields,
  fieldAdmin,
  filterChoices,
  filterItems,
  formatViewState,
  groupChange,
  groupChoices,
  groupItems,
  isBuiltInField,
  moveWithinColumn,
  nextSort,
  parseItemRef,
  parseViewState,
  projectIsPublic,
  projectWriteWarning,
  repoWriteWarning,
  sortItems,
  withViewState,
  type ViewState,
} from "./view-model";

const STATUS: ProjectField = { id: "F_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "O_TODO", name: "Todo" }, { id: "O_DONE", name: "Done" }] };
const SIZE: ProjectField = { id: "F_SIZE", name: "Size", dataType: "SINGLE_SELECT", options: [{ id: "S_S", name: "S" }, { id: "S_L", name: "L" }] };
const TAGS: ProjectField = { id: "F_TAGS", name: "Tags", dataType: "MULTI_SELECT", options: [{ id: "T_A", name: "a" }, { id: "T_B", name: "b" }] };
const EST: ProjectField = { id: "F_EST", name: "Estimate", dataType: "NUMBER" };
const DUE: ProjectField = { id: "F_DUE", name: "Due", dataType: "DATE" };
const NOTE: ProjectField = { id: "F_NOTE", name: "Note", dataType: "TEXT" };
const SPRINT: ProjectField = {
  id: "F_SPRINT",
  name: "Sprint",
  dataType: "ITERATION",
  iterations: [{ id: "IT_1", title: "Sprint 1", startDate: "2026-12-01", duration: 14 }],
};
const BUILT_INS: ProjectField[] = ["ASSIGNEES", "LABELS", "MILESTONE", "REPOSITORY", "REVIEWERS", "LINKED_PULL_REQUESTS", "TITLE", "TRACKS"].map((t) => ({
  id: `F_${t}`,
  name: t,
  dataType: t,
}));

function item(id: string, over: Partial<ProjectItem> & { title?: string; labels?: string[]; size?: string; est?: number } = {}): ProjectItem {
  const { title = id, labels, size, est, ...rest } = over;
  const fields = [
    ...(size ? [{ fieldId: "F_SIZE", name: "Size", dataType: "SINGLE_SELECT", value: size, display: size }] : []),
    ...(est !== undefined ? [{ fieldId: "F_EST", name: "Estimate", dataType: "NUMBER", value: est, display: String(est) }] : []),
  ];
  return {
    id,
    status: null,
    content: labels
      ? { type: "ISSUE", id: `C_${id}`, number: Number(id.replace(/\D/g, "") || 1), title, url: "u", state: "OPEN", repository: "o/r", labels: labels.map((n) => ({ id: n, name: n, color: "ededed" })), milestone: null }
      : { type: "DRAFT_ISSUE", id: `C_${id}`, title, body: "" },
    assignees: [],
    fields,
    ...rest,
  };
}

function project(items: ProjectItem[]): Project {
  return {
    id: "P1",
    number: 1,
    title: "Roadmap",
    url: "u",
    closed: false,
    public: false,
    owner: "o",
    status: { id: "F_STATUS", options: STATUS.options! },
    fields: [STATUS, SIZE, TAGS, EST, DUE, NOTE, SPRINT, ...BUILT_INS],
    items,
  };
}

const todo = { id: "O_TODO", name: "Todo" };
const done = { id: "O_DONE", name: "Done" };

describe("built-in fields (critic 3 item 16)", () => {
  it("are never offered for rename or delete", () => {
    const p = project([]);
    for (const f of BUILT_INS) {
      expect(isBuiltInField(f)).toBe(true);
      expect(fieldAdmin(f, p)).toMatchObject({ rename: false, remove: false });
    }
  });

  it("custom fields can be renamed and deleted, but the Status field cannot", () => {
    const p = project([]);
    for (const f of [SIZE, TAGS, EST, DUE, NOTE, SPRINT]) expect(fieldAdmin(f, p)).toEqual({ rename: true, remove: true, reason: null });
    expect(fieldAdmin(STATUS, p)).toMatchObject({ rename: false, remove: false });
  });

  it("built-ins and Status are not editable card fields", () => {
    expect(editableFields(project([])).map((f) => f.id)).toEqual(["F_SIZE", "F_TAGS", "F_EST", "F_DUE", "F_NOTE", "F_SPRINT"]);
  });
});

describe("filter parser", () => {
  it("round-trips every key through the URL", () => {
    const state: ViewState = {
      text: "login bug",
      assignee: "mikey",
      label: "good first issue",
      status: "O_TODO",
      fields: { F_SIZE: "S_L", F_OTHER: NONE },
      group: "F_SIZE",
      archived: "include",
      sort: { key: "field:F_EST", dir: "desc" },
    };
    const query = formatViewState(state);
    expect(query.startsWith("?")).toBe(true);
    expect(parseViewState(query)).toEqual(state);
    expect(parseViewState(`#/projects/o/1/table${query}`)).toEqual(state);
  });

  it("writes nothing for the default state and parses an empty query to it", () => {
    expect(formatViewState(DEFAULT_VIEW)).toBe("");
    expect(parseViewState("")).toEqual(DEFAULT_VIEW);
    expect(parseViewState("#/projects/o/1/board")).toEqual(DEFAULT_VIEW);
  });

  it("ignores malformed values", () => {
    const parsed = parseViewState("?status=bad id&f.F_SIZE=<x>&f.bad key=S&archived=sometimes&sort=title:sideways&assignee=-not valid&group=a b");
    expect(parsed).toEqual(DEFAULT_VIEW);
  });

  it("keeps the hash path when the query changes", () => {
    expect(withViewState("#/projects/o/1/board?q=old", { ...DEFAULT_VIEW, text: "new" })).toBe("#/projects/o/1/board?q=new");
    expect(withViewState("#/projects/o/1/board?q=old", DEFAULT_VIEW)).toBe("#/projects/o/1/board");
  });
});

describe("filters", () => {
  const a = item("I1", { title: "Fix login", labels: ["bug"], status: todo, assignees: [{ id: "U1", login: "mikey" }], size: "S_S" });
  const b = item("I2", { title: "Write docs", labels: [], status: done });
  const c = item("D3", { title: "Login idea" });
  const p = project([a, b, c]);
  const ids = (state: Partial<ViewState>) => filterItems(p, { ...DEFAULT_VIEW, ...state }).map((i) => i.id);

  it("matches every word of the text", () => {
    expect(ids({ text: "login" })).toEqual(["I1", "D3"]);
    expect(ids({ text: "login fix" })).toEqual(["I1"]);
    expect(ids({ text: "bug" })).toEqual(["I1"]);
    expect(ids({ text: "@mikey" })).toEqual(["I1"]);
  });

  it("filters by assignee, label, status and a single-select field, including the no-value choice", () => {
    expect(ids({ assignee: "MIKEY" })).toEqual(["I1"]);
    expect(ids({ assignee: NONE })).toEqual(["I2", "D3"]);
    expect(ids({ label: "bug" })).toEqual(["I1"]);
    expect(ids({ label: NONE })).toEqual(["I2", "D3"]);
    expect(ids({ status: "O_DONE" })).toEqual(["I2"]);
    expect(ids({ status: NONE })).toEqual(["D3"]);
    expect(ids({ fields: { F_SIZE: "S_S" } })).toEqual(["I1"]);
    expect(ids({ fields: { F_SIZE: NONE } })).toEqual(["I2", "D3"]);
    expect(ids({ assignee: "mikey", status: "O_DONE" })).toEqual([]);
  });

  it("offers assignee and label choices from the items", () => {
    expect(filterChoices(p)).toEqual({ assignees: ["mikey"], labels: ["bug"] });
  });
});

describe("grouping", () => {
  const a = item("I1", { status: todo, size: "S_L" });
  const b = item("I2", { status: done });
  const c = item("I3", { status: { id: "O_GONE", name: "Gone" }, size: "S_S" });
  const p = project([a, b, c]);

  it("groups by status in option order, with no-status (and unknown options) first", () => {
    const groups = groupItems(p, p.items, "status");
    expect(groups.map((g) => [g.title, g.items.map((i) => i.id)])).toEqual([
      ["No status", ["I3"]],
      ["Todo", ["I1"]],
      ["Done", ["I2"]],
    ]);
    expect(groups[1]).toMatchObject({ fieldId: "F_STATUS", optionId: "O_TODO" });
  });

  it("groups by a single-select field", () => {
    const groups = groupItems(p, p.items, "F_SIZE");
    expect(groups.map((g) => [g.title, g.items.map((i) => i.id)])).toEqual([
      ["No Size", ["I2"]],
      ["S", ["I3"]],
      ["L", ["I1"]],
    ]);
  });

  it("falls back to status for an unknown field, and to one group with no grouping", () => {
    expect(groupItems(p, p.items, "F_DELETED")[1]?.title).toBe("Todo");
    expect(groupItems(p, p.items, NONE)).toEqual([{ key: NONE, title: "All items", fieldId: null, optionId: null, items: p.items }]);
    expect(groupChoices(p).map((c) => c.value)).toEqual(["status", "F_SIZE", NONE]);
  });

  it("turns a group into the write that moves an item there", () => {
    const status = groupItems(p, p.items, "status");
    expect(groupChange(status[2]!, p)).toEqual({ kind: "status", fieldId: "F_STATUS", optionId: "O_DONE" });
    expect(groupChange(status[0]!, p)).toEqual({ kind: "clear", fieldId: "F_STATUS" });
    const size = groupItems(p, p.items, "F_SIZE");
    expect(groupChange(size[1]!, p)).toEqual({ kind: "field", fieldId: "F_SIZE", value: { singleSelectOptionId: "S_S" } });
    expect(groupChange(groupItems(p, p.items, NONE)[0]!, p)).toBeNull();
  });
});

describe("field value builders", () => {
  const v = (fieldId: string, value: string | number | null, optionIds?: string[]) => ({ fieldId, name: "", dataType: "", value, display: String(value ?? ""), ...(optionIds ? { optionIds } : {}) });

  it("clears a field when the editor is emptied, and sends nothing when it was already empty", () => {
    expect(buildFieldChange(SIZE, "", v("F_SIZE", "S_S"))).toEqual({ kind: "clear" });
    expect(buildFieldChange(SPRINT, "", v("F_SPRINT", "IT_1"))).toEqual({ kind: "clear" });
    expect(buildFieldChange(TAGS, [], v("F_TAGS", "T_A", ["T_A"]))).toEqual({ kind: "clear" });
    expect(buildFieldChange(NOTE, "  ", v("F_NOTE", "x"))).toEqual({ kind: "clear" });
    expect(buildFieldChange(EST, "", null)).toEqual({ kind: "unchanged" });
  });

  it("builds multi-select values without duplicates and detects no change", () => {
    expect(buildFieldChange(TAGS, ["T_B", "T_A", "T_B"], null)).toEqual({ kind: "set", value: { multiSelectOptionIds: ["T_B", "T_A"] } });
    expect(buildFieldChange(TAGS, ["T_B", "T_A"], v("F_TAGS", "T_A,T_B", ["T_A", "T_B"]))).toEqual({ kind: "unchanged" });
    expect(buildFieldChange(TAGS, ["T_Z"], null).kind).toBe("invalid");
  });

  it("builds iteration, single-select, number, date and text values", () => {
    expect(buildFieldChange(SPRINT, "IT_1", null)).toEqual({ kind: "set", value: { iterationId: "IT_1" } });
    expect(buildFieldChange(SPRINT, "IT_9", null).kind).toBe("invalid");
    expect(buildFieldChange(SIZE, "S_L", v("F_SIZE", "S_S"))).toEqual({ kind: "set", value: { singleSelectOptionId: "S_L" } });
    expect(buildFieldChange(EST, "3.5", null)).toEqual({ kind: "set", value: { number: 3.5 } });
    expect(buildFieldChange(EST, "-2", null)).toEqual({ kind: "set", value: { number: -2 } });
    expect(buildFieldChange(EST, "3", v("F_EST", 3))).toEqual({ kind: "unchanged" });
    expect(buildFieldChange(EST, "three", null).kind).toBe("invalid");
    expect(buildFieldChange(EST, "Infinity", null).kind).toBe("invalid");
    expect(buildFieldChange(DUE, "2026-02-28", null)).toEqual({ kind: "set", value: { date: "2026-02-28" } });
    expect(buildFieldChange(DUE, "2026-02-30", null).kind).toBe("invalid");
    expect(buildFieldChange(DUE, "2026-02-28", v("F_DUE", "2026-02-28"))).toEqual({ kind: "unchanged" });
    expect(buildFieldChange(NOTE, "hello", null)).toEqual({ kind: "set", value: { text: "hello" } });
    expect(buildFieldChange(BUILT_INS[0]!, "x", null).kind).toBe("invalid");
  });
});

describe("assignee diff (D11)", () => {
  const mikey = { id: "U1", login: "mikey" };
  const sam = { id: "U2", login: "sam" };

  it("sends the full new list and the list the page read", () => {
    expect(assigneeChange([mikey], [mikey, sam])).toEqual({ assigneeIds: ["U1", "U2"], expectedAssigneeIds: ["U1"], added: [sam], removed: [] });
    expect(assigneeChange([mikey, sam], [sam])).toEqual({ assigneeIds: ["U2"], expectedAssigneeIds: ["U1", "U2"], added: [], removed: [mikey] });
    expect(assigneeChange([mikey], [])).toEqual({ assigneeIds: [], expectedAssigneeIds: ["U1"], added: [], removed: [mikey] });
  });

  it("returns null when nothing changed, ignoring order and duplicates", () => {
    expect(assigneeChange([mikey, sam], [sam, mikey])).toBeNull();
    expect(assigneeChange([mikey], [mikey, mikey])).toBeNull();
  });
});

describe("visibility rule (rule 6, D37, D48)", () => {
  it("warns and sends visibilityConfirm before any write to a PUBLIC repository", () => {
    expect(repoWriteWarning("PUBLIC")).toEqual({ warn: true, canConfirm: true, visibilityConfirm: "PUBLIC" });
    expect(repoWriteWarning("PRIVATE")).toEqual({ warn: false, canConfirm: true, visibilityConfirm: undefined });
    expect(repoWriteWarning("INTERNAL")).toEqual({ warn: false, canConfirm: true, visibilityConfirm: undefined });
  });

  it("blocks confirm while the visibility is unknown", () => {
    expect(repoWriteWarning(null)).toEqual({ warn: false, canConfirm: false, visibilityConfirm: undefined });
  });

  it("warns on project writes only when the project is known to be public", () => {
    expect(projectWriteWarning(projectIsPublic({ ...project([]), public: true } as Project))).toEqual({ warn: true });
    expect(projectWriteWarning(projectIsPublic({ ...project([]), public: false } as Project))).toEqual({ warn: false });
    // A response without the field (an older server) counts as unknown.
    expect(projectIsPublic({ ...project([]), public: undefined } as unknown as Project)).toBeNull();
    expect(projectIsPublic(project([]))).toBe(false);
  });
});

describe("sorting", () => {
  const a = item("I1", { title: "b", est: 5 });
  const b = item("I2", { title: "a" });
  const c = item("I3", { title: "c", est: 1 });
  const p = project([a, b, c]);

  it("sorts by title and by a number field with empty values last", () => {
    expect(sortItems(p, p.items, { key: "title", dir: "asc" }).map((i) => i.id)).toEqual(["I2", "I1", "I3"]);
    expect(sortItems(p, p.items, { key: "field:F_EST", dir: "asc" }).map((i) => i.id)).toEqual(["I3", "I1", "I2"]);
    expect(sortItems(p, p.items, { key: "field:F_EST", dir: "desc" }).map((i) => i.id)).toEqual(["I1", "I3", "I2"]);
    expect(sortItems(p, p.items, null)).toBe(p.items);
  });

  it("cycles a header through ascending, descending and off", () => {
    expect(nextSort(null, "title")).toEqual({ key: "title", dir: "asc" });
    expect(nextSort({ key: "title", dir: "asc" }, "title")).toEqual({ key: "title", dir: "desc" });
    expect(nextSort({ key: "title", dir: "desc" }, "title")).toBeNull();
    expect(nextSort({ key: "title", dir: "desc" }, "status")).toEqual({ key: "status", dir: "asc" });
  });
});

describe("reordering", () => {
  // Project order A, x, B, C, where x is in another column.
  const A = item("A");
  const x = item("x");
  const B = item("B");
  const C = item("C");
  const all = [A, x, B, C];
  const column = [A, B, C];

  it("moves up and down inside a column", () => {
    expect(moveWithinColumn(all, column, "B", "up")).toEqual({ afterItemId: null });
    expect(moveWithinColumn(all, column, "C", "up")).toEqual({ afterItemId: "x" });
    expect(moveWithinColumn(all, column, "A", "down")).toEqual({ afterItemId: "B" });
    expect(moveWithinColumn(all, column, "B", "down")).toEqual({ afterItemId: "C" });
    expect(moveWithinColumn(all, column, "A", "up")).toBeNull();
    expect(moveWithinColumn(all, column, "C", "down")).toBeNull();
  });

  it("gives the same write for a drop as for the keyboard move", () => {
    expect(dropPosition(all, column, "C", "B")).toEqual(moveWithinColumn(all, column, "C", "up"));
    expect(dropPosition(all, column, "B", null)).toEqual(moveWithinColumn(all, column, "B", "down"));
    expect(dropPosition(all, column, "B", "B")).toBeNull();
    expect(dropPosition(all, column, "C", null)).toBeNull();
  });

  it("places a dropped card from another column before the target", () => {
    expect(dropPosition(all, column, "x", "A")).toEqual({ afterItemId: null });
    expect(dropPosition(all, column, "x", "C")).toEqual({ afterItemId: "B" });
    expect(dropPosition(all, [], "x", null)).toBeNull();
  });
});

describe("item references", () => {
  it("parses owner/name#number and refuses anything else", () => {
    expect(parseItemRef(" o/repo.js#12 ")).toEqual({ owner: "o", repo: "repo.js", number: 12 });
    expect(parseItemRef("o/repo")).toBeNull();
    expect(parseItemRef("o/..#1")).toBeNull();
    expect(parseItemRef("o/r#0")).toBeNull();
    expect(parseItemRef("-o/r#1")).toBeNull();
  });
});
