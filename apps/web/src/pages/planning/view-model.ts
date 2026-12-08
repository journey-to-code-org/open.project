// Pure view logic for the planning pages (WP-WEB-PLANNING). No I/O and no React, so it is tested directly.
// Buckets come from core's iterationBuckets; this module adds the items per lane and the form and window
// rules. Nothing here stores GitHub data (ADR 0001); every value is derived from the project just read.
import { dayRange } from "../../dates";
import { iterationBuckets, itemTitle, type IterationBucket, type Project, type ProjectField, type ProjectItem } from "@open-project/core";

const DAY_MS = 86_400_000;

/** The bounds the server and the gateway enforce (core gateway.ts: 1 to 90 days, 1 to 50 iterations; VERIFY). */
export const ITERATION_LIMITS = { minDays: 1, maxDays: 90, minCount: 1, maxCount: 50, maxName: 50 } as const;
/** The longest analytics window, both ends included (DESIGN.md 5.1). */
export const MAX_WINDOW_DAYS = 366;

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** True when `s` is YYYY-MM-DD and names a real calendar date. */
export function isRealDate(s: string): boolean {
  if (!YMD.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

/** `ymd` plus `days`, as YYYY-MM-DD (UTC arithmetic). */
export function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Today in the viewer's own calendar, as YYYY-MM-DD. */
export function todayYmd(now: Date = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

export function iterationFields(project: Project): ProjectField[] {
  return project.fields.filter((f) => f.dataType === "ITERATION");
}

export function numberFields(project: Project): ProjectField[] {
  return project.fields.filter((f) => f.dataType === "NUMBER");
}

/** The field id to show: the requested one when it is still an iteration field, else the first one. */
export function pickField(fields: ProjectField[], wanted: string | null | undefined): string | null {
  if (wanted && fields.some((f) => f.id === wanted)) return wanted;
  return fields[0]?.id ?? null;
}

export interface SprintLane {
  /** Stable React key: the iteration id, or "unscheduled". */
  key: string;
  bucket: IterationBucket;
  items: ProjectItem[];
  /** Today falls inside this iteration. */
  current: boolean;
  /** The last day of the iteration (start + duration - 1), or null for unscheduled. */
  lastDay: string | null;
}

/** The iteration id the item is in for `fieldId`, when that iteration is one the field still lists. */
export function laneIdFor(item: ProjectItem, fieldId: string, known: Set<string>): string | null {
  const v = item.fields.find((f) => f.fieldId === fieldId)?.value;
  return typeof v === "string" && known.has(v) ? v : null;
}

/**
 * One lane per iteration bucket, in core's order (start date, then the unscheduled lane last). Items whose
 * iteration the field no longer lists (completed or removed) fall in the unscheduled lane, as core counts them.
 */
export function sprintLanes(
  project: Project,
  opts: { iterationFieldId: string; estimateFieldId?: string | null; today: string },
): SprintLane[] {
  const buckets = iterationBuckets(project, opts);
  const known = new Set(buckets.flatMap((b) => (b.iterationId ? [b.iterationId] : [])));
  const byLane = new Map<string | null, ProjectItem[]>();
  for (const b of buckets) byLane.set(b.iterationId, []);
  for (const item of project.items) byLane.get(laneIdFor(item, opts.iterationFieldId, known))?.push(item);
  return buckets.map((bucket) => {
    const lastDay = bucket.startDate && bucket.durationDays ? addDays(bucket.startDate, bucket.durationDays - 1) : null;
    const current = !!bucket.startDate && !!lastDay && opts.today >= bucket.startDate && opts.today <= lastDay;
    return { key: bucket.iterationId ?? "unscheduled", bucket, items: byLane.get(bucket.iterationId) ?? [], current, lastDay };
  });
}

/** Totals over the lanes shown. `estimate` is null when no estimate field is chosen. */
export function laneTotals(lanes: SprintLane[]): { items: number; estimate: number | null } {
  const items = lanes.reduce((n, l) => n + l.bucket.items, 0);
  const withEstimate = lanes.filter((l) => l.bucket.estimateTotal !== null);
  const estimate = withEstimate.length ? withEstimate.reduce((n, l) => n + (l.bucket.estimateTotal ?? 0), 0) : null;
  return { items, estimate };
}

/** The Sprint card's Move menu: every other lane, as "Move to <title>", with the iteration id to write (null clears it). */
export function laneMoves(lanes: SprintLane[], from: SprintLane): { value: string; label: string; to: string | null }[] {
  return lanes
    .filter((l) => l.key !== from.key)
    .map((l) => ({
      value: l.key,
      label: l.bucket.iterationId ? `Move to ${l.bucket.title}${l.bucket.completed ? " (completed)" : ""}` : "Remove from its iteration",
      to: l.bucket.iterationId,
    }));
}

/** How many of a lane's items are finished: closed issues and merged pull requests, as Analytics counts them. */
export function laneFinished(items: ProjectItem[]): number {
  return items.filter((item) => {
    const c = item.content;
    if (c.type === "ISSUE") return c.state === "CLOSED";
    if (c.type === "PULL_REQUEST") return c.state === "MERGED" || Boolean(c.mergedAt);
    return false;
  }).length;
}

/** The item's number value for the estimate field, or null. */
export function estimateOf(item: ProjectItem, estimateFieldId: string | null | undefined): number | null {
  if (!estimateFieldId) return null;
  const v = item.fields.find((f) => f.fieldId === estimateFieldId)?.value;
  return typeof v === "number" ? v : null;
}

/** The iteration title GitHub shows for an item whose iteration is no longer listed (for a hint on the card). */
export function staleIterationTitle(item: ProjectItem, fieldId: string, known: Set<string>): string | null {
  const fv = item.fields.find((f) => f.fieldId === fieldId);
  if (!fv || typeof fv.value !== "string" || known.has(fv.value)) return null;
  return fv.display || null;
}

export function cardTitle(item: ProjectItem): string {
  return itemTitle(item);
}

export type MoveAction = { kind: "set"; iterationId: string } | { kind: "clear" } | { kind: "none" };

/** What moving an item from lane `from` to lane `to` needs: setFieldValue with iterationId, a clear, or nothing. */
export function moveAction(from: string | null, to: string | null): MoveAction {
  if (from === to) return { kind: "none" };
  return to === null ? { kind: "clear" } : { kind: "set", iterationId: to };
}

// Iteration setup

export interface IterationSetupForm {
  name: string;
  startDate: string;
  durationDays: string;
  count: string;
}

export type IterationSetupErrors = Partial<Record<keyof IterationSetupForm, string>>;

export type IterationSetupResult =
  | { ok: true; value: { name: string; startDate: string; durationDays: number; count: number } }
  | { ok: false; errors: IterationSetupErrors };

function wholeNumber(s: string): number | null {
  const t = s.trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

/** The same rules the server applies, so a bad value is caught before the request. */
export function validateIterationSetup(form: IterationSetupForm): IterationSetupResult {
  const errors: IterationSetupErrors = {};
  const name = form.name.trim();
  if (!name) errors.name = "Enter a field name.";
  else if (name.length > ITERATION_LIMITS.maxName) errors.name = `Use at most ${ITERATION_LIMITS.maxName} characters.`;
  if (!isRealDate(form.startDate)) errors.startDate = "Enter a real date as YYYY-MM-DD.";
  const durationDays = wholeNumber(form.durationDays);
  if (durationDays === null || durationDays < ITERATION_LIMITS.minDays || durationDays > ITERATION_LIMITS.maxDays) {
    errors.durationDays = `Enter a whole number of days from ${ITERATION_LIMITS.minDays} to ${ITERATION_LIMITS.maxDays}.`;
  }
  const count = wholeNumber(form.count);
  if (count === null || count < ITERATION_LIMITS.minCount || count > ITERATION_LIMITS.maxCount) {
    errors.count = `Enter a whole number from ${ITERATION_LIMITS.minCount} to ${ITERATION_LIMITS.maxCount}.`;
  }
  if (Object.keys(errors).length || durationDays === null || count === null) return { ok: false, errors };
  return { ok: true, value: { name, startDate: form.startDate, durationDays, count } };
}

/** The iterations the gateway will create: "Iteration N", back to back from the start date. */
export function previewIterations(startDate: string, durationDays: number, count: number): { title: string; startDate: string; lastDay: string }[] {
  return Array.from({ length: count }, (_, i) => {
    const start = addDays(startDate, i * durationDays);
    return { title: `Iteration ${i + 1}`, startDate: start, lastDay: addDays(start, durationDays - 1) };
  });
}

// Analytics

/** The last `weeks` weeks up to today, both ends included. */
export function defaultWindow(today: string, weeks = 12): { since: string; until: string } {
  return { since: addDays(today, -(weeks * 7 - 1)), until: today };
}

/** The error to show for a window, or null when the server will accept it. */
export function validateWindow(since: string, until: string): string | null {
  if (!isRealDate(since) || !isRealDate(until)) return "Enter both dates as YYYY-MM-DD.";
  if (until < since) return "The end date must be on or after the start date.";
  const days = (Date.parse(until) - Date.parse(since)) / DAY_MS + 1;
  if (days > MAX_WINDOW_DAYS) return `Choose a window of at most ${MAX_WINDOW_DAYS} days.`;
  return null;
}

/** Bar length as a percentage of the largest value. 0 when there is nothing to scale against. */
export function barPercent(value: number, max: number): number {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.min(100, Math.round((value / max) * 100));
}

/** Totals for the throughput table. perWeek is 0 for an empty window, never NaN. */
export function throughputSummary(weeks: { count: number }[]): { total: number; max: number; perWeek: number } {
  const total = weeks.reduce((n, w) => n + w.count, 0);
  const max = weeks.reduce((m, w) => Math.max(m, w.count), 0);
  const perWeek = weeks.length ? Math.round((total / weeks.length) * 10) / 10 : 0;
  return { total, max, perWeek };
}

export function formatDays(days: number | null): string {
  if (days === null) return "No data";
  return days === 1 ? "1 day" : `${days} days`;
}

export function formatRange(start: string | null, lastDay: string | null): string {
  return start && lastDay ? dayRange(start, lastDay) : "No dates";
}

/** The number field a sprint most likely totals: one named like an estimate, or the only number field. */
export function defaultEstimateField(fields: { id: string; name: string }[]): string | null {
  const named = fields.find((f) => /estimate|points|size|effort/i.test(f.name));
  return named?.id ?? (fields.length === 1 ? (fields[0]?.id ?? null) : null);
}

/**
 * Orders overlapping reads. Each read takes a token; only the newest token's answer may be applied, so an
 * older read that finishes last (after two quick moves, or a live invalidation) cannot put the board back.
 */
export function requestSequence(): { next(): { isLatest(): boolean } } {
  let latest = 0;
  return {
    next() {
      const mine = ++latest;
      return { isLatest: () => mine === latest };
    },
  };
}
