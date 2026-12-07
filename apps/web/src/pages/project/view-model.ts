// Pure view logic for the project pages (WP-WEB-PROJECTS, DESIGN.md 3.4). No React and no DOM, so it is
// tested directly in view-model.test.ts. Everything here works on data read from GitHub for this page view;
// nothing is stored (ADR 0001).
import type { Actor, FieldValue, FieldValueInput, Project, ProjectField, ProjectItem, RepoInfo } from "@open-project/core";

export type ArchivedState = "exclude" | "include" | "only";
export type SortDir = "asc" | "desc";

/** The sentinel for "has no value" in a filter or a group. GitHub ids never contain a double underscore prefix like this. */
export const NONE = "__none";

/** Filters, grouping, archive state and table sort. All of it lives in the URL (after "?" in the hash). */
export interface ViewState {
  text: string;
  /** A login, or NONE for unassigned. */
  assignee: string | null;
  /** A label name, or NONE for no labels. */
  label: string | null;
  /** A Status option id, or NONE for no status. */
  status: string | null;
  /** Single-select field id to option id (or NONE). */
  fields: Record<string, string>;
  /** "status", a single-select field id, or NONE for no grouping. */
  group: string;
  archived: ArchivedState;
  sort: { key: string; dir: SortDir } | null;
}

export const DEFAULT_VIEW: ViewState = {
  text: "",
  assignee: null,
  label: null,
  status: null,
  fields: {},
  group: "status",
  archived: "exclude",
  sort: null,
};

const ARCHIVED: readonly ArchivedState[] = ["exclude", "include", "only"];
const ID_RE = /^[A-Za-z0-9_=-]{1,100}$/;
const MAX_TEXT = 200;

function idOrNone(value: string | null): string | null {
  if (value === null) return null;
  return value === NONE || ID_RE.test(value) ? value : null;
}

/** Parses the query part of the hash ("?q=..&group=.."), or a whole hash. Unknown or malformed keys are ignored. */
export function parseViewState(queryOrHash: string): ViewState {
  const at = queryOrHash.indexOf("?");
  const query = at >= 0 ? queryOrHash.slice(at + 1) : queryOrHash.startsWith("#") ? "" : queryOrHash;
  const params = new URLSearchParams(query);
  const fields: Record<string, string> = {};
  for (const [key, value] of params) {
    if (!key.startsWith("f.")) continue;
    const fieldId = key.slice(2);
    const optionId = idOrNone(value);
    if (ID_RE.test(fieldId) && optionId) fields[fieldId] = optionId;
  }
  const archived = params.get("archived");
  const group = params.get("group");
  const sortRaw = params.get("sort");
  let sort: ViewState["sort"] = null;
  if (sortRaw) {
    const cut = sortRaw.lastIndexOf(":");
    const key = cut > 0 ? sortRaw.slice(0, cut) : sortRaw;
    const dir = cut > 0 ? sortRaw.slice(cut + 1) : "asc";
    if (isSortKey(key) && (dir === "asc" || dir === "desc")) sort = { key, dir };
  }
  const assignee = params.get("assignee");
  const label = params.get("label");
  return {
    text: (params.get("q") ?? "").slice(0, MAX_TEXT),
    assignee: assignee && (assignee === NONE || /^[A-Za-z0-9-]{1,39}$/.test(assignee)) ? assignee : null,
    label: label && label.length <= 100 ? label : null,
    status: idOrNone(params.get("status")),
    fields,
    group: group && (group === "status" || group === NONE || ID_RE.test(group)) ? group : DEFAULT_VIEW.group,
    archived: archived && (ARCHIVED as string[]).includes(archived) ? (archived as ArchivedState) : "exclude",
    sort,
  };
}

/** The query string for a view state, "" when everything is the default. Keys are written in a fixed order. */
export function formatViewState(state: ViewState): string {
  const params = new URLSearchParams();
  if (state.text.trim()) params.set("q", state.text.trim().slice(0, MAX_TEXT));
  if (state.assignee) params.set("assignee", state.assignee);
  if (state.label) params.set("label", state.label);
  if (state.status) params.set("status", state.status);
  for (const fieldId of Object.keys(state.fields).sort()) {
    const optionId = state.fields[fieldId];
    if (optionId) params.set(`f.${fieldId}`, optionId);
  }
  if (state.group !== DEFAULT_VIEW.group) params.set("group", state.group);
  if (state.archived !== "exclude") params.set("archived", state.archived);
  if (state.sort) params.set("sort", `${state.sort.key}:${state.sort.dir}`);
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** Replaces the query part of a hash, keeping the path. */
export function withViewState(hash: string, state: ViewState): string {
  const path = hash.split("?")[0] || "#/";
  return `${path}${formatViewState(state)}`;
}

/** True when any filter (not grouping, archive state or sort) is set. */
export function hasFilters(state: ViewState): boolean {
  return Boolean(state.text.trim() || state.assignee || state.label || state.status || Object.keys(state.fields).length);
}

/** How many choice filters are set (search text aside): the count on the phone layout's Filters button. */
export function activeFilterCount(state: ViewState): number {
  return [state.assignee, state.label, state.status].filter(Boolean).length + Object.keys(state.fields).length + (state.archived !== "exclude" ? 1 : 0);
}

// ---- fields ----

/** Field types open.project can create, edit, rename and delete. Anything else is a built-in field (schema:25727). */
export const CUSTOM_FIELD_TYPES: ReadonlySet<string> = new Set(["TEXT", "NUMBER", "DATE", "SINGLE_SELECT", "MULTI_SELECT", "ITERATION"]);

export function isBuiltInField(field: ProjectField): boolean {
  return !CUSTOM_FIELD_TYPES.has(field.dataType);
}

/**
 * What field administration may offer for a field. Built-in fields (ASSIGNEES, LABELS, MILESTONE, REPOSITORY,
 * REVIEWERS, LINKED_PULL_REQUESTS, TITLE, TRACKS and the rest) are never renamed or deleted (critic 3 item 16).
 * The Status field drives the board columns (D36), so it is not renamed or deleted here either.
 */
export function fieldAdmin(field: ProjectField, project: Pick<Project, "status">): { rename: boolean; remove: boolean; reason: string | null } {
  if (isBuiltInField(field)) return { rename: false, remove: false, reason: "Built-in field" };
  if (project.status && field.id === project.status.id) return { rename: false, remove: false, reason: "Drives the board columns" };
  return { rename: true, remove: true, reason: null };
}

/** Custom fields shown and edited on cards and in the table. Status has its own control. */
export function editableFields(project: Project): ProjectField[] {
  return project.fields.filter((f) => CUSTOM_FIELD_TYPES.has(f.dataType) && f.id !== project.status?.id);
}

/** Single-select fields other than Status: the extra filters and grouping choices. */
export function selectFields(project: Project): ProjectField[] {
  return project.fields.filter((f) => f.dataType === "SINGLE_SELECT" && f.id !== project.status?.id);
}

export function valueOf(item: ProjectItem, fieldId: string): FieldValue | null {
  return item.fields.find((v) => v.fieldId === fieldId) ?? null;
}

export type FieldChange =
  | { kind: "set"; value: FieldValueInput }
  | { kind: "clear" }
  | { kind: "unchanged" }
  | { kind: "invalid"; message: string };

function isRealDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

/**
 * Turns an editor's raw value into the write to send. An empty value clears the field (the DELETE route),
 * which replaces the old no-op "—" option. A value equal to the current one sends nothing.
 */
export function buildFieldChange(field: ProjectField, raw: string | string[], current: FieldValue | null): FieldChange {
  const hasValue = current !== null && current.value !== null && current.value !== "";
  const empty = Array.isArray(raw) ? raw.length === 0 : raw.trim() === "";
  if (empty) return hasValue ? { kind: "clear" } : { kind: "unchanged" };

  switch (field.dataType) {
    case "TEXT": {
      const text = String(raw);
      if (text.length > 65536) return { kind: "invalid", message: `${field.name} is too long` };
      return current?.value === text ? { kind: "unchanged" } : { kind: "set", value: { text } };
    }
    case "NUMBER": {
      const text = String(raw).trim();
      const n = Number(text);
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text) || !Number.isFinite(n)) {
        return { kind: "invalid", message: `${field.name} must be a number` };
      }
      return current?.value === n ? { kind: "unchanged" } : { kind: "set", value: { number: n } };
    }
    case "DATE": {
      const text = String(raw).trim();
      if (!isRealDate(text)) return { kind: "invalid", message: `${field.name} must be a date (YYYY-MM-DD)` };
      return String(current?.value ?? "").slice(0, 10) === text ? { kind: "unchanged" } : { kind: "set", value: { date: text } };
    }
    case "SINGLE_SELECT": {
      const id = String(raw);
      if (!field.options?.some((o) => o.id === id)) return { kind: "invalid", message: `Choose one of the ${field.name} options` };
      return current?.value === id ? { kind: "unchanged" } : { kind: "set", value: { singleSelectOptionId: id } };
    }
    case "MULTI_SELECT": {
      const ids = [...new Set(Array.isArray(raw) ? raw : [raw])];
      if (ids.length > 50) return { kind: "invalid", message: `${field.name} takes at most 50 options` };
      if (!ids.every((id) => field.options?.some((o) => o.id === id))) {
        return { kind: "invalid", message: `Choose from the ${field.name} options` };
      }
      const now = current?.optionIds ?? [];
      const same = now.length === ids.length && ids.every((id) => now.includes(id));
      return same ? { kind: "unchanged" } : { kind: "set", value: { multiSelectOptionIds: ids } };
    }
    case "ITERATION": {
      const id = String(raw);
      if (!field.iterations?.some((i) => i.id === id)) return { kind: "invalid", message: `Choose one of the ${field.name} iterations` };
      return current?.value === id ? { kind: "unchanged" } : { kind: "set", value: { iterationId: id } };
    }
    default:
      return { kind: "invalid", message: `${field.name} cannot be edited here` };
  }
}

// ---- assignees ----

/**
 * The full-list write for an assignee edit (D11: drafts take only a full list, so every edit sends one).
 * expectedAssigneeIds is what the page last read, so GitHub's list is not overwritten if it changed (409).
 * Null when nothing changed.
 */
export function assigneeChange(current: Actor[], next: Actor[]): { assigneeIds: string[]; expectedAssigneeIds: string[]; added: Actor[]; removed: Actor[] } | null {
  const currentIds = new Set(current.map((a) => a.id));
  const seen = new Set<string>();
  const unique = next.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
  const added = unique.filter((a) => !currentIds.has(a.id));
  const removed = current.filter((a) => !seen.has(a.id));
  if (added.length === 0 && removed.length === 0) return null;
  return { assigneeIds: unique.map((a) => a.id), expectedAssigneeIds: current.map((a) => a.id), added, removed };
}

// ---- draft text ----

export interface DraftText {
  title: string;
  body: string;
}

export type DraftSaveOutcome =
  | { kind: "invalid"; note: string }
  | { kind: "unchanged" }
  | { kind: "saved" }
  /** The typed text stays in the form so the person can retry; `note` says why it was not saved. */
  | { kind: "failed"; note: string };

/**
 * Saves a draft's title and body, sending only the parts that changed. A failed save keeps what the person
 * typed (up to 64 KB of body): the form keeps `typed`, shows the note, and offers a separate discard.
 */
export async function saveDraftText(
  typed: DraftText,
  saved: DraftText,
  onSave: (input: { title?: string; body?: string }) => Promise<string | null>,
): Promise<DraftSaveOutcome> {
  if (!typed.title.trim()) return { kind: "invalid", note: "A draft needs a title." };
  const input: { title?: string; body?: string } = {};
  if (typed.title !== saved.title) input.title = typed.title.trim();
  if (typed.body !== saved.body) input.body = typed.body;
  if (input.title === undefined && input.body === undefined) return { kind: "unchanged" };
  const failed = await onSave(input);
  if (failed === null) return { kind: "saved" };
  return { kind: "failed", note: `The draft was not saved (${failed}). Your changes are still here, so you can try again or discard them.` };
}

// ---- promoting a draft ----

/**
 * The repository a draft is promoted into. The list holds at most the owner's first 100 repositories, so a
 * typed owner/name is always offered and, when filled in, wins over the list choice. A typed repository
 * counts as selected only once its lookup (which gives the visibility) has answered for that name.
 */
export function promoteTarget(input: { repos: RepoInfo[] | null; choice: string; manual: string; manualRepo: RepoInfo | null }): {
  target: string;
  selected: RepoInfo | null;
} {
  const typed = input.manual.trim();
  if (typed) {
    const matches = input.manualRepo !== null && input.manualRepo.nameWithOwner.toLowerCase() === typed.toLowerCase();
    return { target: typed, selected: matches ? input.manualRepo : null };
  }
  return { target: input.choice, selected: input.repos?.find((r) => r.nameWithOwner === input.choice) ?? null };
}

// ---- visibility (rule 6, D37, D48) ----

export type Visibility = "PUBLIC" | "PRIVATE" | "INTERNAL" | null;

export interface WriteWarning {
  /** Show the public-content warning before the write. */
  warn: boolean;
  /** The confirm button may be enabled. False while visibility is unknown. */
  canConfirm: boolean;
  /** The value to send as visibilityConfirm. */
  visibilityConfirm: "PUBLIC" | undefined;
}

/** A write into a repository: a PUBLIC repository warns and sends visibilityConfirm; unknown blocks confirm. */
export function repoWriteWarning(visibility: Visibility): WriteWarning {
  return { warn: visibility === "PUBLIC", canConfirm: visibility !== null, visibilityConfirm: visibility === "PUBLIC" ? "PUBLIC" : undefined };
}

/**
 * ProjectV2.public (schema: "Returns true if the project is public"), from core's Project. Null only when the
 * value is missing (an older server response), which counts as unknown.
 */
export function projectIsPublic(project: Project): boolean | null {
  const value: unknown = project.public;
  return typeof value === "boolean" ? value : null;
}

/**
 * Draft creation and item edits on a public project (D48). Known public warns, and draft writes then send
 * visibilityConfirm. Unknown does not block the board: the server re-reads ProjectV2.public on draft writes
 * and answers 422 (gate "visibility") when a public project's write lacks the confirm.
 */
export function projectWriteWarning(isPublic: boolean | null): { warn: boolean } {
  return { warn: isPublic === true };
}

// ---- filtering, grouping, sorting ----

function contentText(item: ProjectItem): string {
  const c = item.content;
  if (c.type === "REDACTED") return "";
  const parts = [c.title];
  if (c.type === "DRAFT_ISSUE") parts.push("draft");
  else {
    parts.push(`${c.repository}#${c.number}`, `#${c.number}`, c.type === "PULL_REQUEST" ? "pr pull request" : "issue");
    for (const l of c.labels ?? []) parts.push(l.name);
    if (c.milestone) parts.push(c.milestone.title);
  }
  for (const a of item.assignees) parts.push(a.login, `@${a.login}`);
  return parts.join(" ").toLowerCase();
}

export function labelsOf(item: ProjectItem): { id: string; name: string; color: string }[] {
  return item.content.type === "ISSUE" || item.content.type === "PULL_REQUEST" ? (item.content.labels ?? []) : [];
}

/** Applies the filters. Every word of the text must match somewhere in the item. */
export function filterItems(project: Project, state: ViewState): ProjectItem[] {
  const words = state.text.toLowerCase().split(/\s+/).filter(Boolean);
  return project.items.filter((item) => {
    if (words.length) {
      const text = contentText(item);
      if (!words.every((w) => text.includes(w))) return false;
    }
    if (state.assignee) {
      if (state.assignee === NONE ? item.assignees.length > 0 : !item.assignees.some((a) => a.login.toLowerCase() === state.assignee!.toLowerCase())) return false;
    }
    if (state.label) {
      const labels = labelsOf(item);
      if (state.label === NONE ? labels.length > 0 : !labels.some((l) => l.name === state.label)) return false;
    }
    if (state.status) {
      if (state.status === NONE ? item.status !== null : item.status?.id !== state.status) return false;
    }
    for (const [fieldId, optionId] of Object.entries(state.fields)) {
      const value = valueOf(item, fieldId)?.value ?? null;
      if (optionId === NONE ? value !== null && value !== "" : value !== optionId) return false;
    }
    return true;
  });
}

export interface Group {
  key: string;
  title: string;
  /** The field the group is built on, null for no grouping. */
  fieldId: string | null;
  /** The option the group stands for; null is the "no value" group. */
  optionId: string | null;
  items: ProjectItem[];
}

/** The fields an item can be grouped by: Status (when the project has it) and every other single-select field. */
export function groupChoices(project: Project): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  if (project.status) out.push({ value: "status", label: "Status" });
  for (const f of selectFields(project)) out.push({ value: f.id, label: f.name });
  out.push({ value: NONE, label: "No grouping" });
  return out;
}

/**
 * Groups items in option order with the "no value" group first, as toBoard does. An unknown group key (a
 * field that was deleted) falls back to Status, and to a single group without Status.
 */
export function groupItems(project: Project, items: ProjectItem[], group: string): Group[] {
  if (group === NONE || (group === "status" && !project.status)) {
    return [{ key: NONE, title: "All items", fieldId: null, optionId: null, items }];
  }
  const field = group === "status" ? null : selectFields(project).find((f) => f.id === group);
  if (group !== "status" && !field) return groupItems(project, items, project.status ? "status" : NONE);

  const fieldId = field ? field.id : project.status!.id;
  const options = field ? (field.options ?? []) : project.status!.options;
  const optionOf = (item: ProjectItem): string | null => {
    if (!field) return item.status?.id ?? null;
    const v = valueOf(item, field.id)?.value;
    return typeof v === "string" && v ? v : null;
  };
  const known = new Set(options.map((o) => o.id));
  const groups: Group[] = [
    {
      key: NONE,
      title: field ? `No ${field.name}` : "No status",
      fieldId,
      optionId: null,
      items: items.filter((i) => {
        const o = optionOf(i);
        return o === null || !known.has(o);
      }),
    },
  ];
  for (const option of options) {
    groups.push({ key: option.id, title: option.name, fieldId, optionId: option.id, items: items.filter((i) => optionOf(i) === option.id) });
  }
  return groups;
}

/** Values for the assignee and label filters, from the items on the page. */
export function filterChoices(project: Project): { assignees: string[]; labels: string[] } {
  const assignees = new Set<string>();
  const labels = new Set<string>();
  for (const item of project.items) {
    for (const a of item.assignees) assignees.add(a.login);
    for (const l of labelsOf(item)) labels.add(l.name);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  return { assignees: [...assignees].sort(byName), labels: [...labels].sort(byName) };
}

const BASE_SORT_KEYS = new Set(["title", "type", "repository", "status", "assignees", "labels", "milestone"]);

function isSortKey(key: string): boolean {
  return BASE_SORT_KEYS.has(key) || (key.startsWith("field:") && ID_RE.test(key.slice(6)));
}

export function itemTitle(item: ProjectItem): string {
  return item.content.type === "REDACTED" ? "No access to this item" : item.content.title;
}

function sortValue(project: Project, item: ProjectItem, key: string): string | number | null {
  const c = item.content;
  switch (key) {
    case "title":
      return c.type === "REDACTED" ? null : c.title.toLowerCase();
    case "type":
      return c.type === "DRAFT_ISSUE" ? "draft" : c.type === "ISSUE" ? "issue" : c.type === "PULL_REQUEST" ? "pull request" : null;
    case "repository":
      return c.type === "ISSUE" || c.type === "PULL_REQUEST" ? `${c.repository.toLowerCase()}#${String(c.number).padStart(10, "0")}` : null;
    case "status": {
      if (!item.status || !project.status) return null;
      const index = project.status.options.findIndex((o) => o.id === item.status!.id);
      return index < 0 ? null : index;
    }
    case "assignees":
      return item.assignees.length ? item.assignees.map((a) => a.login.toLowerCase()).sort().join(",") : null;
    case "labels": {
      const names = labelsOf(item).map((l) => l.name.toLowerCase()).sort();
      return names.length ? names.join(",") : null;
    }
    case "milestone":
      return c.type === "ISSUE" || c.type === "PULL_REQUEST" ? (c.milestone?.title.toLowerCase() ?? null) : null;
    default: {
      const fieldId = key.slice(6);
      const field = project.fields.find((f) => f.id === fieldId);
      const v = valueOf(item, fieldId);
      if (!field || !v || v.value === null || v.value === "") return null;
      if (field.dataType === "NUMBER") return typeof v.value === "number" ? v.value : Number(v.value);
      if (field.dataType === "SINGLE_SELECT") {
        const index = (field.options ?? []).findIndex((o) => o.id === v.value);
        return index < 0 ? null : index;
      }
      if (field.dataType === "ITERATION") {
        const it = (field.iterations ?? []).find((i) => i.id === v.value);
        return it ? it.startDate : null;
      }
      return v.display.toLowerCase();
    }
  }
}

/** Sorts a copy. Empty values go last in both directions; ties keep the project order. */
export function sortItems(project: Project, items: ProjectItem[], sort: ViewState["sort"]): ProjectItem[] {
  if (!sort) return items;
  const factor = sort.dir === "asc" ? 1 : -1;
  return items
    .map((item, index) => ({ item, index, value: sortValue(project, item, sort.key) }))
    .sort((a, b) => {
      if (a.value === null && b.value === null) return a.index - b.index;
      if (a.value === null) return 1;
      if (b.value === null) return -1;
      const cmp = typeof a.value === "number" && typeof b.value === "number" ? a.value - b.value : String(a.value).localeCompare(String(b.value));
      return cmp === 0 ? a.index - b.index : cmp * factor;
    })
    .map((x) => x.item);
}

/** The next sort when a column header is pressed: ascending, then descending, then off. */
export function nextSort(current: ViewState["sort"], key: string): ViewState["sort"] {
  if (!current || current.key !== key) return { key, dir: "asc" };
  return current.dir === "asc" ? { key, dir: "desc" } : null;
}

// ---- reordering (moveItem: the item goes after afterItemId in the project order, or first for null) ----

/**
 * The position write for moving an item one place up or down inside its column. `all` is the project order
 * (GitHub returns items by position), `column` the column's items in that order. Null when it cannot move.
 */
export function moveWithinColumn(all: ProjectItem[], column: ProjectItem[], itemId: string, direction: "up" | "down"): { afterItemId: string | null } | null {
  const index = column.findIndex((i) => i.id === itemId);
  if (index < 0) return null;
  if (direction === "down") {
    if (!column[index + 1]) return null;
    return dropPosition(all, column, itemId, column[index + 2]?.id ?? null);
  }
  const prev = column[index - 1];
  return prev ? dropPosition(all, column, itemId, prev.id) : null;
}

/** The id of the item just before `targetId` in the project order, skipping `skipId`. Null when it is first. */
function itemBefore(all: ProjectItem[], targetId: string, skipId: string): string | null {
  const rest = all.filter((i) => i.id !== skipId);
  const at = rest.findIndex((i) => i.id === targetId);
  return at > 0 ? rest[at - 1]!.id : null;
}

/**
 * The position write for a drop: before `beforeId` in the target column, or at its end for null. Null when the
 * order does not change (a drop on itself, or at the end of a column with no other items).
 * Drag and drop and the keyboard Move up and Move down buttons both use this module, so they give the same result.
 */
export function dropPosition(all: ProjectItem[], column: ProjectItem[], draggedId: string, beforeId: string | null): { afterItemId: string | null } | null {
  if (beforeId === draggedId) return null;
  const others = column.filter((i) => i.id !== draggedId);
  if (beforeId === null) {
    if (column[column.length - 1]?.id === draggedId) return null;
    const last = others[others.length - 1];
    return last ? { afterItemId: last.id } : null;
  }
  if (!others.some((i) => i.id === beforeId)) return null;
  // Already directly before the target: nothing to do.
  const draggedIndex = all.findIndex((i) => i.id === draggedId);
  if (draggedIndex >= 0 && all[draggedIndex + 1]?.id === beforeId) return null;
  return { afterItemId: itemBefore(all, beforeId, draggedId) };
}

/** The write that puts an item into another group: the Status option, a field option, or a clear. */
export function groupChange(group: Group, project: Project): { kind: "status"; fieldId: string; optionId: string } | { kind: "field"; fieldId: string; value: FieldValueInput } | { kind: "clear"; fieldId: string } | null {
  if (!group.fieldId) return null;
  const isStatus = project.status?.id === group.fieldId;
  if (group.optionId === null) return { kind: "clear", fieldId: group.fieldId };
  if (isStatus) return { kind: "status", fieldId: group.fieldId, optionId: group.optionId };
  return { kind: "field", fieldId: group.fieldId, value: { singleSelectOptionId: group.optionId } };
}

/** The current group of an item, for the card's "Move to" control. */
export function groupKeyOf(item: ProjectItem, groups: Group[]): string {
  return groups.find((g) => g.items.some((i) => i.id === item.id))?.key ?? NONE;
}

/** "owner/name" for an issue or pull request reference, with a positive number. Null when it does not parse. */
export function parseItemRef(text: string): { owner: string; repo: string; number: number } | null {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})#(\d{1,10})\s*$/.exec(text);
  if (!m) return null;
  const number = Number(m[3]);
  if (!Number.isSafeInteger(number) || number < 1 || number > 2147483647) return null;
  if (m[2] === "." || m[2] === "..") return null;
  return { owner: m[1]!, repo: m[2]!, number };
}
