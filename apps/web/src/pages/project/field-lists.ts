// Pure helpers for the option and iteration editors (D21, D47). The server checks everything again; these build the
// request from the rows on screen and say what a save will remove, so the page can ask before removing anything.
import type { FieldForEdit, IterationEditRequest, OptionEditRequest, Project, ProjectField } from "@open-project/core";
import { isBuiltInField } from "./view-model";

export interface OptionRow {
  /** The option's id, or null for a row added here. */
  id: string | null;
  name: string;
  color: string;
  description: string;
  removed: boolean;
}

export interface IterationRow {
  id: string | null;
  title: string;
  startDate: string;
  duration: string;
  removed: boolean;
}

/** Which list a field's editor changes: options for select fields (Status too: its options are the columns), iterations for iteration fields. */
export function listEditing(field: ProjectField, _project: Pick<Project, "status">): "options" | "iterations" | null {
  if (isBuiltInField(field)) return null;
  if (field.dataType === "SINGLE_SELECT" || field.dataType === "MULTI_SELECT") return "options";
  if (field.dataType === "ITERATION") return "iterations";
  return null;
}

export function optionRows(field: FieldForEdit): OptionRow[] {
  return (field.options ?? []).map((o) => ({ id: o.id, name: o.name, color: o.color, description: o.description, removed: false }));
}

/** Only the iterations that are not completed are editable; completed ones are shown, not sent. */
export function iterationRows(field: FieldForEdit): IterationRow[] {
  return (field.iterations ?? []).filter((i) => !i.completed).map((i) => ({ id: i.id, title: i.title, startDate: i.startDate, duration: String(i.duration), removed: false }));
}

/** The request for the rows on screen, and the names of what it removes. A string is a message for the person. */
export function buildOptionEdit(field: FieldForEdit, rows: OptionRow[]): { request: OptionEditRequest; removedNames: string[] } | string {
  const kept = rows.filter((r) => !r.removed && !(r.id === null && r.name.trim() === ""));
  if (kept.length === 0) return "Keep at least one option.";
  const names = new Set<string>();
  for (const r of kept) {
    const name = r.name.trim();
    if (!name) return "Every option needs a name.";
    if (names.has(name.toLowerCase())) return `Two options are named "${name}".`;
    names.add(name.toLowerCase());
  }
  const removed = rows.filter((r) => r.removed && r.id !== null);
  return {
    request: {
      options: kept.map((r) => ({ ...(r.id ? { id: r.id } : {}), name: r.name.trim(), color: r.color, description: r.description.trim() })),
      expectedOptionIds: (field.options ?? []).map((o) => o.id),
      removeOptionIds: removed.map((r) => r.id as string),
    },
    removedNames: removed.map((r) => r.name),
  };
}

export function buildIterationEdit(field: FieldForEdit, rows: IterationRow[]): { request: IterationEditRequest; removedNames: string[] } | string {
  const kept = rows.filter((r) => !r.removed);
  const iterations: IterationEditRequest["iterations"] = [];
  for (const r of kept) {
    const title = r.title.trim();
    if (!title) return "Every iteration needs a title.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.startDate)) return `Choose a start date for "${title}".`;
    const duration = Number(r.duration);
    if (!Number.isInteger(duration) || duration < 1 || duration > 90) return `"${title}" must last 1 to 90 days.`;
    iterations.push({ ...(r.id ? { id: r.id } : {}), title, startDate: r.startDate, duration });
  }
  const removed = rows.filter((r) => r.removed && r.id !== null);
  return {
    request: {
      iterations,
      expectedIterationIds: (field.iterations ?? []).map((i) => i.id),
      removeIterationIds: removed.map((r) => r.id as string),
    },
    removedNames: removed.map((r) => r.title),
  };
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * A new row that starts the day after the latest iteration ends (completed ones count), with the field's default
 * length, titled after the count. With no iterations at all it starts `today`.
 */
export function nextIterationRow(field: FieldForEdit, rows: IterationRow[], today: string): IterationRow {
  const spans = [
    ...(field.iterations ?? []).filter((i) => i.completed).map((i) => ({ startDate: i.startDate, duration: i.duration })),
    ...rows.filter((r) => !r.removed && /^\d{4}-\d{2}-\d{2}$/.test(r.startDate)).map((r) => ({ startDate: r.startDate, duration: Number(r.duration) || 0 })),
  ];
  const end = spans.reduce<string | null>((latest, s) => {
    const e = addDays(s.startDate, s.duration);
    return latest === null || e > latest ? e : latest;
  }, null);
  const duration = field.defaultDuration && field.defaultDuration > 0 ? field.defaultDuration : 14;
  const count = (field.iterations ?? []).filter((i) => i.completed).length + rows.filter((r) => !r.removed).length;
  return { id: null, title: `Iteration ${count + 1}`, startDate: end ?? today, duration: String(duration), removed: false };
}
