// Pure planning functions over a Project snapshot (DESIGN.md 3.1, 4.1). No I/O.
// Dates are ISO calendar dates (YYYY-MM-DD) or ISO timestamps, and all day arithmetic is UTC.
// No history is stored (D6): cycle time starts when the item joined the board (D26), and throughput
// counts the end times the caller passes in.
import type { Project } from "./types";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const NO_STATUS = "No status";

export interface IterationBucket {
  iterationId: string | null;
  title: string;
  startDate: string | null;
  durationDays: number | null;
  items: number;
  estimateTotal: number | null;
  completed: boolean;
}

/** YYYY-MM-DD of `date` plus `days`, in UTC. */
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * One bucket per iteration of the iteration field, ordered by start date, then one "No iteration" bucket
 * for items without a (known) iteration. Items on a deleted iteration count as unscheduled.
 * `estimateTotal` sums the number field `estimateFieldId`; it is null when no estimate field is given.
 * An iteration is completed when `today` is on or after its end (start + duration days, end exclusive).
 */
export function iterationBuckets(
  project: Project,
  opts: { iterationFieldId: string; estimateFieldId?: string | null; today: string },
): IterationBucket[] {
  const field = project.fields.find((f) => f.id === opts.iterationFieldId);
  const iterations = [...(field?.iterations ?? [])].sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title));
  const known = new Set(iterations.map((i) => i.id));
  const totals = new Map<string | null, { items: number; estimate: number }>();
  for (const it of iterations) totals.set(it.id, { items: 0, estimate: 0 });
  totals.set(null, { items: 0, estimate: 0 });

  for (const item of project.items) {
    const iter = item.fields.find((f) => f.fieldId === opts.iterationFieldId);
    const key = typeof iter?.value === "string" && known.has(iter.value) ? iter.value : null;
    const bucket = totals.get(key) ?? { items: 0, estimate: 0 };
    bucket.items += 1;
    if (opts.estimateFieldId) {
      const est = item.fields.find((f) => f.fieldId === opts.estimateFieldId);
      if (typeof est?.value === "number") bucket.estimate += est.value;
    }
    totals.set(key, bucket);
  }

  const today = opts.today.slice(0, 10);
  const estimateTotal = (t: { estimate: number }): number | null => (opts.estimateFieldId ? t.estimate : null);
  const out: IterationBucket[] = iterations.map((it) => {
    const t = totals.get(it.id) ?? { items: 0, estimate: 0 };
    return {
      iterationId: it.id,
      title: it.title,
      startDate: it.startDate,
      durationDays: it.duration,
      items: t.items,
      estimateTotal: estimateTotal(t),
      completed: today >= addDays(it.startDate, it.duration),
    };
  });
  const none = totals.get(null) ?? { items: 0, estimate: 0 };
  out.push({ iterationId: null, title: "No iteration", startDate: null, durationDays: null, items: none.items, estimateTotal: estimateTotal(none), completed: false });
  return out;
}

export interface CycleStats {
  count: number;
  medianDays: number | null;
  p85Days: number | null;
}

/**
 * Cycle time in days (one decimal). Samples whose end is before their start, or that do not parse, are
 * left out of `count`. p85 is the nearest-rank value: the ceil(0.85 n)-th smallest sample.
 */
export function cycleStats(samples: { startedAt: string; endedAt: string }[]): CycleStats {
  const days = samples
    .map((s) => (Date.parse(s.endedAt) - Date.parse(s.startedAt)) / DAY_MS)
    .filter((d) => Number.isFinite(d) && d >= 0)
    .sort((a, b) => a - b);
  const n = days.length;
  if (n === 0) return { count: 0, medianDays: null, p85Days: null };
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? days[mid]! : (days[mid - 1]! + days[mid]!) / 2;
  const p85 = days[Math.ceil(0.85 * n) - 1]!;
  return { count: n, medianDays: round1(median), p85Days: round1(p85) };
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/** Monday 00:00 UTC of the week containing `ms`. */
function mondayOf(ms: number): number {
  const d = new Date(ms);
  const offset = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset);
}

/**
 * Items ended per ISO week (Monday start, UTC) for end times in [sinceIso, untilIso). Weeks with no
 * items are included, so the result is continuous from the week of `sinceIso` to the last week before
 * `untilIso`. Returns [] when the range is empty.
 */
export function throughputByWeek(endedAt: string[], sinceIso: string, untilIso: string): { weekStart: string; count: number }[] {
  const since = Date.parse(sinceIso);
  const until = Date.parse(untilIso);
  if (!(since < until)) return [];
  const first = mondayOf(since);
  const starts: number[] = [];
  for (let w = first; w < until; w += WEEK_MS) starts.push(w);
  const counts = new Array<number>(starts.length).fill(0);
  for (const t of endedAt) {
    const ms = Date.parse(t);
    if (!(ms >= since && ms < until)) continue;
    const idx = Math.round((mondayOf(ms) - first) / WEEK_MS);
    if (idx >= 0 && idx < counts.length) counts[idx] = (counts[idx] ?? 0) + 1;
  }
  return starts.map((w, i) => ({ weekStart: new Date(w).toISOString().slice(0, 10), count: counts[i] ?? 0 }));
}

/**
 * Items per Status option, in the field's option order, with zero counts kept. Items without a status
 * are counted under "No status", which appears only when non-zero. Every item is counted; the caller
 * decides which statuses are done.
 */
export function wipByStatus(project: Project): { status: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of project.items) {
    const key = item.status?.name ?? NO_STATUS;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const options = project.status?.options.map((o) => o.name) ?? [];
  const out = options.map((name) => ({ status: name, count: counts.get(name) ?? 0 }));
  for (const [name, count] of counts) {
    if (name !== NO_STATUS && !options.includes(name)) out.push({ status: name, count });
  }
  const none = counts.get(NO_STATUS);
  if (none) out.push({ status: NO_STATUS, count: none });
  return out;
}
