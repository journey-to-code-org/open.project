// Standup and report schedules (DESIGN.md 3.9, D22). A schedule fires once a day at a local time in an IANA
// time zone, runs as its creator's token, and posts only what PUBLIC repositories show (D31). The worker task
// "discord-schedules" ticks every 30 seconds (DESIGN.md 2.9); the store claims each due schedule once.
import { NotFoundError, type ActingGateways } from "@open-project/core";
import type { DiscordSchedule, Store } from "@open-project/store";
import type { Logger, WorkerTask } from "@open-project/sync";
import { isReauth } from "./common";
import { buildReport, buildStandup } from "./standup";

export const SCHEDULES_TASK_NAME = "discord-schedules";
export const SCHEDULE_TICK_MS = 30_000;
/** Schedules claimed per tick. */
export const SCHEDULE_BATCH = 10;

const LOCAL_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TIME_ZONE = /^(UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2})$/;

export function parseLocalTime(localTime: string): { hour: number; minute: number } | null {
  const m = LOCAL_TIME.exec(localTime.trim());
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

/** True for an IANA zone name the runtime knows (for example America/New_York or UTC). */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.length > 64 || !TIME_ZONE.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallClock(timeZone: string, t: number): Wall {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(t))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour! % 24, minute: parts.minute!, second: parts.second! };
}

/** The zone's offset from UTC at instant t, in milliseconds (local minus UTC). */
function offsetMs(timeZone: string, t: number): number {
  const w = wallClock(timeZone, t);
  const local = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return local - Math.floor(t / 1000) * 1000;
}

/**
 * The instant at which the zone's wall clock shows the given local date and time. In a fall-back overlap the
 * earlier instant wins. In a spring-forward gap the time does not exist, and the instant just after the gap
 * (the same number of minutes past the shifted hour) is used, so a schedule never skips a day.
 */
export function zonedTimeToUtc(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const t1 = naive - offsetMs(timeZone, naive);
  const t2 = naive - offsetMs(timeZone, t1);
  const matches = (t: number) => {
    const w = wallClock(timeZone, t);
    return w.year === year && w.month === month && w.day === day && w.hour === hour && w.minute === minute;
  };
  if (matches(t2)) return t2;
  if (matches(t1)) return t1;
  return Math.max(t1, t2);
}

/** The first run strictly after `after`: today's local time if it is still ahead, otherwise tomorrow's. */
export function nextRunAt(localTime: string, timeZone: string, after: number): number {
  const time = parseLocalTime(localTime);
  if (!time) throw new RangeError(`local time must be HH:MM, got ${localTime}`);
  if (!isValidTimeZone(timeZone)) throw new RangeError(`unknown time zone ${timeZone}`);
  const today = wallClock(timeZone, after);
  for (let k = 0; k < 3; k++) {
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + k));
    const candidate = zonedTimeToUtc(timeZone, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), time.hour, time.minute);
    if (candidate > after) return candidate;
  }
  throw new Error("no next run found");
}

/** YYYY-MM-DD in the zone at instant t. */
export function localDate(timeZone: string, t: number): string {
  const w = wallClock(timeZone, t);
  return `${w.year}-${String(w.month).padStart(2, "0")}-${String(w.day).padStart(2, "0")}`;
}

/** Schedule ids are one per channel and kind, so "on" replaces the earlier setting. */
export function scheduleId(kind: DiscordSchedule["kind"], channelId: string): string {
  return `${kind}:${channelId}`;
}

export interface ScheduleDeps {
  store: Store;
  /** Acts as the schedule's creator (D22). */
  forUser(githubId: number): Promise<ActingGateways>;
  /** Posts one message to a channel. allowed_mentions parses nothing (bot.ts). */
  send(channelId: string, content: string): Promise<void>;
  log: Logger;
}

export const REASON_REAUTH = "The person who set this up must sign in to open.project again";
export const REASON_UNMAPPED = "This channel no longer tracks a project or repository";
export const REASON_NO_PROJECT = "Reports need a project; run /project use";
export const REASON_NO_READ = "The person who set this up can no longer read the project";

type Outcome = { post: string | null } | { disable: string };

async function compose(deps: ScheduleDeps, s: DiscordSchedule, now: number): Promise<Outcome> {
  const mapping = await deps.store.getChannelProject(s.channelId);
  const repos = await deps.store.reposForChannel(s.channelId);
  if (!mapping && repos.length === 0) return { disable: REASON_UNMAPPED };
  if (s.kind === "report" && !mapping) return { disable: REASON_NO_PROJECT };
  const gw = await deps.forUser(s.createdBy);
  const today = localDate(s.timezone, now);
  try {
    if (s.kind === "standup") return { post: await buildStandup(gw, { projectId: mapping?.projectId ?? null, repos, now }) };
    return { post: await buildReport(gw, { projectId: mapping!.projectId, today }) };
  } catch (err) {
    if (err instanceof NotFoundError) return { disable: REASON_NO_READ };
    throw err;
  }
}

/** True while the schedule still exists, is enabled and holds this run's lease (checked again before sending). */
async function stillClaimed(store: Store, s: DiscordSchedule, lease: number): Promise<boolean> {
  const current = (await store.schedulesForChannel(s.channelId)).find((x) => x.id === s.id);
  return !!current && current.enabled && current.nextRunAt === lease;
}

/**
 * One tick: claim the due schedules (each once; the store advances nextRunAt as a lease), post each one, then
 * write the real next run. A schedule whose creator lost their sign-in, or whose channel lost its mapping, is
 * disabled with a reason (D22). Other failures skip this run and keep the schedule.
 */
export async function runDueSchedules(deps: ScheduleDeps, now: number, limit = SCHEDULE_BATCH): Promise<{ posted: number; disabled: number; failed: number }> {
  const due = await deps.store.claimDueSchedules(now, limit);
  const totals = { posted: 0, disabled: 0, failed: 0 };
  for (const s of due) {
    const next = nextRunAt(s.localTime, s.timezone, now);
    // s.nextRunAt is the claim's lease. The write-back is conditional on it, so a schedule deleted (/standup off,
    // unmap), disabled (/unlink, logout) or set again (/standup on) while this run was composing is left alone.
    const lease = s.nextRunAt;
    const finish = (patch: { nextRunAt: number; lastRunAt?: number; disabledReason?: string }) => deps.store.finishScheduleRun(s.id, lease, patch);
    try {
      const outcome = await compose(deps, s, now);
      if ("disable" in outcome) {
        await finish({ disabledReason: outcome.disable, nextRunAt: next });
        deps.log.warn({ scheduleId: s.id, kind: s.kind, reason: outcome.disable }, "discord schedule disabled");
        totals.disabled++;
        continue;
      }
      if (!(await stillClaimed(deps.store, s, lease))) {
        deps.log.info?.({ scheduleId: s.id, kind: s.kind }, "discord schedule changed during the run; nothing sent");
        continue;
      }
      // Private repositories produce no output, not even generic text (D31): null posts nothing.
      if (outcome.post !== null) {
        await deps.send(s.channelId, outcome.post);
        totals.posted++;
      }
      await finish({ nextRunAt: next, lastRunAt: now });
    } catch (err) {
      if (isReauth(err)) {
        await finish({ disabledReason: REASON_REAUTH, nextRunAt: next });
        deps.log.warn({ scheduleId: s.id, kind: s.kind, reason: REASON_REAUTH }, "discord schedule disabled");
        totals.disabled++;
        continue;
      }
      totals.failed++;
      deps.log.error({ scheduleId: s.id, kind: s.kind, err: err instanceof Error ? err.name : "Error" }, "discord schedule failed; skipping this run");
      await finish({ nextRunAt: next });
    }
  }
  return totals;
}

/** The 30-second worker task (DESIGN.md 2.9). */
export function schedulesTask(deps: ScheduleDeps): WorkerTask {
  return {
    name: SCHEDULES_TASK_NAME,
    everyMs: SCHEDULE_TICK_MS,
    async run(now: number) {
      await runDueSchedules(deps, now);
    },
  };
}
