// One way to show dates across the app: "Dec 6, 2026", in the reader's locale. Calendar days (YYYY-MM-DD, and
// GitHub's midnight-UTC due dates) are read as UTC so the day never shifts with the reader's time zone.

const DAY: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "numeric" };

function parse(value: string | number): Date {
  return new Date(value);
}

/** "Dec 6, 2026" for an ISO time or epoch milliseconds, in local time. The input comes back when it is not a date. */
export function shortDate(value: string | number): string {
  const d = parse(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleDateString(undefined, DAY);
}

/** "Dec 6, 2026, 3:04 PM" in local time. */
export function shortDateTime(value: string | number): string {
  const d = parse(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A calendar day (YYYY-MM-DD, or an ISO time at midnight UTC) as "Dec 19, 2026", read in UTC. */
export function calendarDay(value: string, opts: { year?: boolean } = {}): string {
  const d = parse(value.length === 10 ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(undefined, { ...DAY, year: opts.year === false ? undefined : "numeric", timeZone: "UTC" });
}

/** "Dec 7 – Dec 20, 2026", or with both years when they differ. */
export function dayRange(start: string, end: string): string {
  const sameYear = start.slice(0, 4) === end.slice(0, 4);
  return `${calendarDay(start, { year: !sameYear })} – ${calendarDay(end)}`;
}

/** True when a calendar day is before today (UTC days, as GitHub stores due dates). */
export function isPastDay(value: string, now: Date = new Date()): boolean {
  return value.slice(0, 10) < now.toISOString().slice(0, 10);
}
