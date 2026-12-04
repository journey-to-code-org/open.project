// Editing an existing field's options (D21) and iterations (D47).
//
// GitHub's updateProjectV2Field replaces the whole option or iteration list. An entry sent with its id keeps its
// identity, so the items that use it keep their value. An entry left out is removed, and every item value that used
// it is cleared on every item of the project. So a plan here:
//
// - starts from a fresh read of the field, never from what the client last saw;
// - refuses when the field changed since the client read it (expected ids differ): FieldConflictError, HTTP 409;
// - refuses to remove anything the caller did not name in `removeIds`, and to name anything that is not removed,
//   so an option or iteration is never dropped by accident or by a stale form;
// - always sends completed iterations back unchanged: history is not editable here.
//
// The pure planners are exported for tests; ProjectGateway wires them to GitHub.
import { InvalidInputError } from "./types";

/** ProjectV2SingleSelectFieldOptionColor (schema). */
export const OPTION_COLORS = ["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

/** The most options a select field may have after an edit (matches field creation). */
export const MAX_OPTIONS = 50;
/** The most iterations that are not completed after an edit (matches field creation). */
export const MAX_ACTIVE_ITERATIONS = 50;
/** An iteration lasts this many days at most (matches field creation; VERIFY against GitHub). */
export const MAX_ITERATION_DAYS = 90;
export const MAX_TITLE = 100;
export const MAX_DESCRIPTION = 100;

export interface EditableOption {
  id: string;
  name: string;
  color: string;
  description: string;
}

export interface EditableIteration {
  id: string;
  title: string;
  startDate: string;
  duration: number;
  completed: boolean;
}

/** A field read for editing. options for select fields; iterations (with completed ones) for iteration fields. */
export interface FieldForEdit {
  id: string;
  name: string;
  dataType: string;
  projectId: string;
  options?: EditableOption[];
  iterations?: EditableIteration[];
  /** The field's default iteration length in days (configuration.duration). */
  defaultDuration?: number;
}

export interface OptionEdit {
  /** Present for an option that already exists; absent for a new one. */
  id?: string;
  name: string;
  color: string;
  description?: string;
}

export interface IterationEdit {
  id?: string;
  title: string;
  startDate: string;
  duration: number;
}

export interface OptionEditRequest {
  options: OptionEdit[];
  /** Every option id the client saw. Differs from GitHub's current list: 409. */
  expectedOptionIds: string[];
  /** The option ids the edit removes, named on purpose. Must equal what the edit leaves out. */
  removeOptionIds: string[];
}

export interface IterationEditRequest {
  /** The iterations that are not completed, after the edit. Completed iterations are kept as they are. */
  iterations: IterationEdit[];
  /** Every iteration id the client saw, completed ones too. */
  expectedIterationIds: string[];
  /** The iteration ids the edit removes. Completed iterations cannot be removed. */
  removeIterationIds: string[];
}

/** The field changed on GitHub since the client read it. HTTP 409: read again and redo the edit. */
export class FieldConflictError extends Error {
  constructor(message = "This field changed on GitHub since you opened it. Reload and make the change again.") {
    super(message);
    this.name = "FieldConflictError";
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((x) => right.has(x));
}

/** Refuses unless `named` lists exactly the ids that `removed` holds. */
function checkRemovals(kind: "option" | "iteration", removed: string[], named: string[], nameOf: (id: string) => string): void {
  const removedSet = new Set(removed);
  const unnamed = removed.filter((id) => !named.includes(id));
  if (unnamed.length > 0) {
    const names = unnamed.map(nameOf).join(", ");
    throw new InvalidInputError(
      `This change removes the ${kind}${unnamed.length > 1 ? "s" : ""} ${names}, which clears ${unnamed.length > 1 ? "their" : "its"} value on every item. Confirm the removal to go ahead.`,
    );
  }
  const notRemoved = named.filter((id) => !removedSet.has(id));
  if (notRemoved.length > 0) throw new InvalidInputError(`A ${kind} marked for removal is still in the list`);
}

export function isRealDay(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

export function addDaysTo(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The options list to send: existing options with their ids (so item values stay), new ones without. */
export function planOptionEdit(field: FieldForEdit, req: OptionEditRequest): { options: { id?: string; name: string; color: string; description: string }[]; removed: string[] } {
  if (field.dataType !== "SINGLE_SELECT" && field.dataType !== "MULTI_SELECT") {
    throw new InvalidInputError("Only single-select and multi-select fields have options");
  }
  const current = field.options ?? [];
  if (!sameSet(current.map((o) => o.id), req.expectedOptionIds)) throw new FieldConflictError();
  if (req.options.length === 0) throw new InvalidInputError("A select field needs at least one option");
  if (req.options.length > MAX_OPTIONS) throw new InvalidInputError(`A select field has at most ${MAX_OPTIONS} options`);

  const currentIds = new Set(current.map((o) => o.id));
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const options = req.options.map((o) => {
    if (o.id !== undefined) {
      if (!currentIds.has(o.id)) throw new InvalidInputError("An option id is not one of this field's options");
      if (seenIds.has(o.id)) throw new InvalidInputError("An option is listed twice");
      seenIds.add(o.id);
    }
    const name = o.name.trim();
    if (!name) throw new InvalidInputError("Every option needs a name");
    if (name.length > MAX_TITLE) throw new InvalidInputError(`An option name has at most ${MAX_TITLE} characters`);
    const key = name.toLowerCase();
    if (seenNames.has(key)) throw new InvalidInputError(`Two options are named "${name}"`);
    seenNames.add(key);
    if (!(OPTION_COLORS as readonly string[]).includes(o.color)) throw new InvalidInputError(`Unknown option colour ${o.color}`);
    const description = (o.description ?? "").trim();
    if (description.length > MAX_DESCRIPTION) throw new InvalidInputError(`An option description has at most ${MAX_DESCRIPTION} characters`);
    return { ...(o.id !== undefined ? { id: o.id } : {}), name, color: o.color, description };
  });

  const removed = current.filter((o) => !seenIds.has(o.id)).map((o) => o.id);
  checkRemovals("option", removed, req.removeOptionIds, (id) => `"${current.find((o) => o.id === id)?.name ?? id}"`);
  return { options, removed };
}

/**
 * The iteration configuration to send: completed iterations unchanged, then the edited ones, in date order. The
 * configuration's startDate is the earliest iteration's start and its duration is the field's default length.
 */
export function planIterationEdit(
  field: FieldForEdit,
  req: IterationEditRequest,
): { configuration: { startDate: string; duration: number; iterations: { id?: string; title: string; startDate: string; duration: number }[] }; removed: string[] } {
  if (field.dataType !== "ITERATION") throw new InvalidInputError("Only iteration fields have iterations");
  const all = field.iterations ?? [];
  if (!sameSet(all.map((i) => i.id), req.expectedIterationIds)) throw new FieldConflictError();
  const completed = all.filter((i) => i.completed);
  const active = all.filter((i) => !i.completed);
  if (req.iterations.length > MAX_ACTIVE_ITERATIONS) throw new InvalidInputError(`A field has at most ${MAX_ACTIVE_ITERATIONS} iterations that are not completed`);

  const activeIds = new Set(active.map((i) => i.id));
  const completedIds = new Set(completed.map((i) => i.id));
  const seenIds = new Set<string>();
  const edited = req.iterations.map((it) => {
    if (it.id !== undefined) {
      if (completedIds.has(it.id)) throw new InvalidInputError("A completed iteration cannot be changed");
      if (!activeIds.has(it.id)) throw new InvalidInputError("An iteration id is not one of this field's iterations");
      if (seenIds.has(it.id)) throw new InvalidInputError("An iteration is listed twice");
      seenIds.add(it.id);
    }
    const title = it.title.trim();
    if (!title) throw new InvalidInputError("Every iteration needs a title");
    if (title.length > MAX_TITLE) throw new InvalidInputError(`An iteration title has at most ${MAX_TITLE} characters`);
    if (!isRealDay(it.startDate)) throw new InvalidInputError("startDate must be a real date in YYYY-MM-DD form");
    if (!Number.isInteger(it.duration) || it.duration < 1 || it.duration > MAX_ITERATION_DAYS) {
      throw new InvalidInputError(`An iteration lasts 1 to ${MAX_ITERATION_DAYS} days`);
    }
    return { ...(it.id !== undefined ? { id: it.id } : {}), title, startDate: it.startDate, duration: it.duration };
  });

  const removedNamed = req.removeIterationIds.filter((id) => completedIds.has(id));
  if (removedNamed.length > 0) throw new InvalidInputError("A completed iteration cannot be removed");
  const removed = active.filter((i) => !seenIds.has(i.id)).map((i) => i.id);
  checkRemovals("iteration", removed, req.removeIterationIds, (id) => `"${active.find((i) => i.id === id)?.title ?? id}"`);

  const kept = completed.map((i) => ({ id: i.id, title: i.title, startDate: i.startDate, duration: i.duration }));
  const iterations = [...kept, ...edited].sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));
  if (iterations.length === 0) throw new InvalidInputError("An iteration field needs at least one iteration");
  // Overlapping iterations are refused here: an item's iteration must be one span of days.
  for (let i = 1; i < iterations.length; i++) {
    const prev = iterations[i - 1]!;
    const next = iterations[i]!;
    if (next.startDate < addDaysTo(prev.startDate, prev.duration)) {
      throw new InvalidInputError(`"${next.title}" starts before "${prev.title}" ends`);
    }
  }
  return {
    configuration: {
      startDate: iterations[0]!.startDate,
      duration: field.defaultDuration && field.defaultDuration >= 1 ? field.defaultDuration : iterations[0]!.duration,
      iterations,
    },
    removed,
  };
}
