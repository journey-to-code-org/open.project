// Calendar feeds (ADR 0003): the iCalendar (RFC 5545) text a person subscribes to, the repository and board references
// they name, and the events read for those references as the person who owns the feed. Rendering and parsing are pure.
// collectCalendarEvents calls only the gateway methods it is given. A source that cannot be read is skipped and named by
// its reference, never by its content. Nothing here stores anything: the store keeps the feed, the server serves it.
import type { ActingGateways } from "./gateways";
import { GraphQLRequestError, isNotFound } from "./graphql";
import { GitHubRequestError } from "./rest";
import { InvalidInputError } from "./types";

export interface CalendarEvent {
  /** Stable across refreshes: "milestone-<node id>@open-project" or "iteration-<iteration id>@open-project". */
  uid: string;
  summary: string;
  description: string;
  url: string | null;
  /** YYYY-MM-DD: the first day of an all-day event. */
  start: string;
  /** YYYY-MM-DD: the day after the last day (the DTEND of an all-day event). */
  endExclusive: string;
}

/** The sources a feed names. Same shape as CalendarFeedSources in @open-project/store; the server passes one for the other. */
export interface CalendarSources {
  /** "owner/name" */
  repos: string[];
  /** "owner/number" */
  boards: string[];
}

/** Open milestones read per repository, in pages of 100. Past this many, the rest are left out (5 reads at most). */
const MILESTONE_LIMIT = 500;
const ITERATION_LIMIT = 60;
/** How many sources a feed reads at once. Each batch finishes before the next starts. */
const READ_BATCH = 4;
/** The longest iteration a feed shows, in days. A longer one is left out rather than failing the feed. */
const ITERATION_MAX_DAYS = 3650;
/** RFC 5545 section 3.1: a content line is folded so that no physical line is longer than 75 octets. */
const FOLD_OCTETS = 75;
const PRODID = "-//open.project//Calendar feed//EN";
/** C0 controls other than tab, line feed and carriage return (those two are escaped as \n), plus DEL. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
/** GitHub's limits: an owner (user or organisation) is at most 39 characters, a repository name at most 100. */
const OWNER_MAX = 39;
const NAME_MAX = 100;
const BOARD_NUMBER = /^[1-9]\d*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** GitHub's wording for a source that cannot be read as this person (NotFoundError says "not found or not accessible"). */
const UNREADABLE = /not found|not accessible/i;
const RATE_LIMIT = /rate limit/i;

const REPO_MESSAGE = "A repository reference must look like owner/name";
const BOARD_MESSAGE = "A board reference must look like owner/number";

/** Parses "owner/name". Throws InvalidInputError on anything else, including an owner over 39 or a name over 100 characters. */
export function parseRepoRef(ref: string): { owner: string; name: string } {
  const parts = ref.trim().split("/");
  const [owner, name] = parts;
  if (parts.length !== 2 || !isSegment(owner, OWNER_MAX) || !isSegment(name, NAME_MAX)) throw new InvalidInputError(REPO_MESSAGE);
  return { owner, name };
}

/**
 * Parses "owner/number", where number is a positive integer written without a sign or leading zeros. Throws InvalidInputError
 * on anything else, including an owner over 39 characters.
 */
export function parseBoardRef(ref: string): { owner: string; number: number } {
  const parts = ref.trim().split("/");
  const [owner, digits] = parts;
  if (parts.length !== 2 || !isSegment(owner, OWNER_MAX) || digits === undefined || !BOARD_NUMBER.test(digits)) {
    throw new InvalidInputError(BOARD_MESSAGE);
  }
  const number = Number(digits);
  if (!Number.isSafeInteger(number)) throw new InvalidInputError(BOARD_MESSAGE);
  return { owner, number };
}

/**
 * One owner or repository name: GitHub's letters, digits, "-", "_" and "." (but not "." or ".." on their own), at most `max`
 * characters. The characters are ASCII, so the length is the character count.
 */
function isSegment(value: string | undefined, max: number): value is string {
  return value !== undefined && value.length <= max && SEGMENT.test(value) && value !== "." && value !== "..";
}

/** RFC 5545 text: CRLF line endings, TEXT values escaped, lines folded at 75 octets. DTSTAMP is `now` in UTC. */
export function renderCalendar(name: string, events: CalendarEvent[], now: Date): string {
  const stamp = utcStamp(now);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(name)}`,
    ...events.flatMap((event) => eventLines(event, stamp)),
    "END:VCALENDAR",
  ];
  return lines.flatMap(foldLine).map((line) => `${line}\r\n`).join("");
}

/**
 * Reads the events for a feed's sources as the person who owns it. A source that cannot be read is skipped and its
 * reference is listed in `skipped`. Any other error is rethrown. Events are unique by uid and ordered by start day,
 * then summary.
 */
export async function collectCalendarEvents(
  gateways: Pick<ActingGateways, "repos" | "projects">,
  sources: CalendarSources,
): Promise<{ events: CalendarEvent[]; skipped: string[] }> {
  // The reads are started lazily, a batch at a time, so GitHub never sees more than READ_BATCH of them in flight.
  const starts: (() => Promise<Read>)[] = [
    ...sources.repos.map((ref) => () => settle(ref, () => milestoneEvents(gateways.repos, ref))),
    ...sources.boards.map((ref) => () => settle(ref, () => iterationEvents(gateways.projects, ref))),
  ];
  const reads: Read[] = [];
  for (let i = 0; i < starts.length; i += READ_BATCH) {
    reads.push(...(await Promise.all(starts.slice(i, i + READ_BATCH).map((start) => start()))));
  }
  const byUid = new Map<string, CalendarEvent>();
  for (const event of reads.flatMap((read) => read.events)) {
    if (!byUid.has(event.uid)) byUid.set(event.uid, event);
  }
  return {
    events: [...byUid.values()].sort(byStartThenSummary),
    skipped: reads.filter((read) => read.skipped).map((read) => read.ref),
  };
}

/** OPEN milestones with a due date, from at most 500 open milestones per repository. The due date's UTC day is the all-day date. */
async function milestoneEvents(repos: Pick<ActingGateways["repos"], "listMilestones">, ref: string): Promise<CalendarEvent[]> {
  const { owner, name } = parseRepoRef(ref);
  const milestones = await repos.listMilestones(owner, name, "OPEN", MILESTONE_LIMIT);
  return milestones.flatMap((milestone) => {
    const start = milestone.dueOn?.slice(0, 10);
    if (milestone.state !== "OPEN" || start === undefined || !isDay(start)) return [];
    return [
      {
        uid: `milestone-${milestone.id}@open-project`,
        summary: `Milestone: ${milestone.title} (${owner}/${name})`,
        description: `${milestone.openIssues} open, ${milestone.closedIssues} closed.`,
        url: `https://github.com/${owner}/${name}/milestone/${milestone.number}`,
        start,
        endExclusive: shiftDay(start, 1),
      },
    ];
  });
}

/**
 * The iterations of every ITERATION field of the board (a board can have a Sprint field and a Release field), completed and
 * current. An iteration that usableIteration refuses is left out. At most 60 per board: the most recent by start day.
 */
async function iterationEvents(
  projects: Pick<ActingGateways["projects"], "findProject" | "getProjectFields">,
  ref: string,
): Promise<CalendarEvent[]> {
  const { owner, number } = parseBoardRef(ref);
  const project = await projects.findProject(owner, number);
  // getProjectFields reads the fields and their iterations without the items (getProject would read every item).
  const iterations = (await projects.getProjectFields(project.id)).flatMap((f) => (f.dataType === "ITERATION" ? (f.iterations ?? []) : []));
  return iterations
    .filter((iteration) => usableIteration(iteration.startDate, iteration.duration))
    .sort((a, b) => compareText(a.startDate, b.startDate))
    .slice(-ITERATION_LIMIT)
    .map((iteration) => ({
      uid: `iteration-${iteration.id}@open-project`,
      summary: `Iteration: ${iteration.title} (${project.title})`,
      description: `${project.title} on GitHub`,
      url: project.url,
      start: iteration.startDate,
      endExclusive: shiftDay(iteration.startDate, iteration.duration),
    }));
}

interface Read {
  ref: string;
  events: CalendarEvent[];
  skipped: boolean;
}

/** Reads one source. A source that cannot be read as this person is skipped; any other error is rethrown. */
async function settle(ref: string, read: () => Promise<CalendarEvent[]>): Promise<Read> {
  try {
    return { ref, events: await read(), skipped: false };
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    return { ref, events: [], skipped: true };
  }
}

/**
 * True for a source GitHub will not let this person read: not found, refused (a FORBIDDEN GraphQL error, as SAML
 * enforcement gives, or a 403). A rate limit is never a skip: it is about the person's budget, not the source.
 */
function isUnreadable(error: unknown): boolean {
  if (isRateLimit(error)) return false;
  if (isNotFound(error)) return true;
  if (error instanceof GraphQLRequestError && error.type === "FORBIDDEN") return true;
  if (error instanceof GitHubRequestError && error.status === 403) return true;
  return error instanceof Error && UNREADABLE.test(error.message);
}

/** GitHub's rate limits: a GraphQL RATE_LIMITED, a 429, or any error whose message says "rate limit". */
function isRateLimit(error: unknown): boolean {
  if (error instanceof GraphQLRequestError && error.type === "RATE_LIMITED") return true;
  if (error instanceof GitHubRequestError && error.status === 429) return true;
  return error instanceof Error && RATE_LIMIT.test(error.message);
}

function byStartThenSummary(a: CalendarEvent, b: CalendarEvent): number {
  return compareText(a.start, b.start) || compareText(a.summary, b.summary) || compareText(a.uid, b.uid);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function eventLines(event: CalendarEvent, stamp: string): string[] {
  const start = dateValue(event.start, "start");
  const end = dateValue(event.endExclusive, "end");
  if (event.endExclusive <= event.start) throw new InvalidInputError("An event must end after the day it starts");
  return [
    "BEGIN:VEVENT",
    `UID:${escapeText(event.uid)}`,
    `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${start}`,
    `DTEND;VALUE=DATE:${end}`,
    `SUMMARY:${escapeText(event.summary)}`,
    `DESCRIPTION:${escapeText(event.description)}`,
    ...(event.url === null ? [] : [`URL:${event.url}`]),
    "TRANSP:TRANSPARENT",
    "END:VEVENT",
  ];
}

/** The YYYYMMDD form of a YYYY-MM-DD day, as an all-day DATE value. */
function dateValue(day: string, which: string): string {
  if (!isDay(day)) throw new InvalidInputError(`An event ${which} must be a day written as YYYY-MM-DD`);
  return day.replaceAll("-", "");
}

/**
 * An iteration a feed shows: a real start day, a length of 1 to ITERATION_MAX_DAYS whole days, and an end day that is also
 * a real day (so the DTEND can be written, even for an iteration near the year 9999).
 */
function usableIteration(startDate: string, duration: number): boolean {
  if (!isDay(startDate) || !Number.isInteger(duration) || duration < 1 || duration > ITERATION_MAX_DAYS) return false;
  return isDay(shiftDay(startDate, duration));
}

/** True for a real calendar day written as YYYY-MM-DD. */
function isDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** YYYY-MM-DD plus whole days, in UTC. */
function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** 2026-11-29T12:00:00.000Z becomes 20261129T120000Z. */
function utcStamp(now: Date): string {
  if (Number.isNaN(now.getTime())) throw new InvalidInputError("The calendar time must be a valid date");
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * RFC 5545 TEXT: backslash, semicolon and comma are escaped with a backslash, and a line break becomes \n. Every other C0
 * control character and DEL becomes a space first, so none reaches the output. A tab is kept.
 */
function escapeText(value: string): string {
  return value
    .replace(CONTROL, " ")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/**
 * Splits one content line into physical lines of at most 75 octets (UTF-8). Each continuation starts with a space and
 * a character is never split across two lines.
 */
function foldLine(line: string): string[] {
  const physical: string[] = [];
  let current = "";
  let octets = 0;
  for (const char of line) {
    const size = octetsOf(char);
    if (octets + size > FOLD_OCTETS) {
      physical.push(current);
      current = " ";
      octets = 1;
    }
    current += char;
    octets += size;
  }
  physical.push(current);
  return physical;
}

/** The UTF-8 length of one character (a code point; a lone surrogate counts as 3, as UTF-8 encodes U+FFFD). */
function octetsOf(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4;
}
