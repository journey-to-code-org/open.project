import { describe, expect, it, vi } from "vitest";
import { collectCalendarEvents, parseBoardRef, parseRepoRef, renderCalendar, type CalendarEvent } from "./calendar";
import type { ActingGateways } from "./gateways";
import { GraphQLRequestError } from "./graphql";
import type { MilestoneInfo } from "./repos";
import { GitHubRequestError } from "./rest";
import { InvalidInputError, NotFoundError, type ProjectField } from "./types";

const NOW = new Date("2026-11-29T12:00:00Z");

function event(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    uid: "milestone-MI_1@open-project",
    summary: "Milestone: v1.0 (open-project/web)",
    description: "4 open, 6 closed.",
    url: "https://github.com/open-project/web/milestone/3",
    start: "2026-12-15",
    endExclusive: "2026-12-16",
    ...overrides,
  };
}

/** Physical lines of an rendered calendar, without the empty string after the final CRLF. */
function lines(ics: string): string[] {
  return ics.split("\r\n");
}

/** The physical lines of the X-WR-CALNAME property (three lines for the 200-character case). */
function calnameLines(ics: string): string[] {
  const physical = lines(ics);
  const start = physical.findIndex((line) => line.startsWith("X-WR-CALNAME:"));
  const following = physical.findIndex((line, index) => index > start && !line.startsWith(" "));
  return physical.slice(start, following);
}

function unfold(physical: string[]): string {
  return physical.map((line, index) => (index === 0 ? line : line.slice(1))).join("");
}

function octets(line: string): number {
  return new TextEncoder().encode(line).length;
}

function milestone(overrides: Partial<MilestoneInfo> = {}): MilestoneInfo {
  return {
    id: "MI_1",
    number: 3,
    title: "v1.0",
    state: "OPEN",
    dueOn: "2026-12-15T08:00:00Z",
    description: null,
    openIssues: 4,
    closedIssues: 6,
    ...overrides,
  };
}

const PROJECT = {
  id: "PVT_2",
  number: 2,
  title: "Web board",
  url: "https://github.com/orgs/open-project/projects/2",
  closed: false,
  owner: "open-project",
};

function iterationField(iterations: { id: string; title: string; startDate: string; duration: number }[]): ProjectField {
  return {
    id: "PVTIF_1",
    name: "Sprint",
    dataType: "ITERATION",
    iterations: iterations.map((iteration) => ({ ...iteration, completed: false })),
  };
}

type ListMilestones = ActingGateways["repos"]["listMilestones"];
type FindProject = ActingGateways["projects"]["findProject"];
type GetProjectFields = ActingGateways["projects"]["getProjectFields"];
type Gateways = Pick<ActingGateways, "repos" | "projects">;

/**
 * Plain fakes for the three gateway methods collectCalendarEvents uses. A method that is not given throws when called,
 * so a test fails if it reaches the network or a method it did not expect.
 */
function gateways(fakes: { listMilestones?: ListMilestones; findProject?: FindProject; getProjectFields?: GetProjectFields }): Gateways {
  const unexpected = (name: string) => async () => {
    throw new Error(`unexpected call to ${name}`);
  };
  return {
    repos: { listMilestones: fakes.listMilestones ?? unexpected("listMilestones") } as unknown as ActingGateways["repos"],
    projects: {
      findProject: fakes.findProject ?? unexpected("findProject"),
      getProjectFields: fakes.getProjectFields ?? unexpected("getProjectFields"),
    } as unknown as ActingGateways["projects"],
  };
}

describe("rule 1: parseRepoRef", () => {
  it("accepts owner/name made of letters, digits, '-', '_' and '.'", () => {
    expect(parseRepoRef("open-project/web.app_2")).toEqual({ owner: "open-project", name: "web.app_2" });
  });

  it("trims spaces around the whole reference", () => {
    expect(parseRepoRef("  open-project/web \n")).toEqual({ owner: "open-project", name: "web" });
  });

  it("refuses an owner longer than 39 characters and a name longer than 100, and accepts exactly those lengths", () => {
    expect(() => parseRepoRef(`${"a".repeat(40)}/web`)).toThrow(InvalidInputError);
    expect(() => parseRepoRef(`open-project/${"n".repeat(101)}`)).toThrow(InvalidInputError);
    expect(parseRepoRef(`${"a".repeat(39)}/${"n".repeat(100)}`)).toEqual({ owner: "a".repeat(39), name: "n".repeat(100) });
  });

  it.each(["open-project", "open-project/web/extra", "/web", "open-project/", "/", "", "open project/web", "open-project/we b", "open-project/web*", "../web", "./web", "a//b"])(
    "rejects %j with InvalidInputError",
    (ref) => {
      expect(() => parseRepoRef(ref)).toThrow(InvalidInputError);
    },
  );
});

describe("rule 2: parseBoardRef", () => {
  it("accepts owner/number and trims spaces around it", () => {
    expect(parseBoardRef(" open-project/12 ")).toEqual({ owner: "open-project", number: 12 });
  });

  it("refuses a board owner longer than 39 characters, and accepts exactly 39", () => {
    expect(() => parseBoardRef(`${"o".repeat(40)}/3`)).toThrow(InvalidInputError);
    expect(parseBoardRef(`${"o".repeat(39)}/3`)).toEqual({ owner: "o".repeat(39), number: 3 });
  });

  it.each([
    "open-project",
    "open-project/0",
    "open-project/1.5",
    "open-project/01",
    "open-project/-1",
    "open-project/+1",
    "open-project/abc",
    "open-project/",
    "/3",
    "open-project/3/4",
    "open project/3",
    "open-project/9007199254740993",
    "",
  ])("rejects %j with InvalidInputError", (ref) => {
    expect(() => parseBoardRef(ref)).toThrow(InvalidInputError);
  });
});

describe("rule 3: renderCalendar", () => {
  it("ends every line with CRLF and wraps the calendar in BEGIN and END", () => {
    const ics = renderCalendar("Work", [event()], NOW);
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });

  it("writes the header, with the calendar name escaped, and no VEVENT when there are no events", () => {
    expect(renderCalendar("open.project: Work, home", [], NOW)).toBe(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//open.project//Calendar feed//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        String.raw`X-WR-CALNAME:open.project: Work\, home`,
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
  });

  it("writes an event's properties in order, with DTSTAMP in UTC and all-day DATE values", () => {
    const physical = lines(renderCalendar("x", [event()], NOW));
    const begin = physical.indexOf("BEGIN:VEVENT");
    const end = physical.indexOf("END:VEVENT");
    expect(physical.slice(begin, end + 1)).toEqual([
      "BEGIN:VEVENT",
      "UID:milestone-MI_1@open-project",
      "DTSTAMP:20261129T120000Z",
      "DTSTART;VALUE=DATE:20261215",
      "DTEND;VALUE=DATE:20261216",
      "SUMMARY:Milestone: v1.0 (open-project/web)",
      String.raw`DESCRIPTION:4 open\, 6 closed.`,
      "URL:https://github.com/open-project/web/milestone/3",
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
    ]);
  });

  it("drops the milliseconds from DTSTAMP", () => {
    const ics = renderCalendar("x", [event()], new Date("2026-11-29T12:00:00.987Z"));
    expect(ics).toContain("DTSTAMP:20261129T120000Z\r\n");
  });

  it("leaves out URL when the event has none, and keeps TRANSP right after DESCRIPTION", () => {
    const physical = lines(renderCalendar("x", [event({ url: null })], NOW));
    expect(physical.some((line) => line.startsWith("URL:"))).toBe(false);
    const transp = physical.indexOf("TRANSP:TRANSPARENT");
    expect(physical[transp - 1]).toBe(String.raw`DESCRIPTION:4 open\, 6 closed.`);
  });

  it.each([
    ["a\\b", String.raw`SUMMARY:a\\b`],
    ["a;b", String.raw`SUMMARY:a\;b`],
    ["a,b", String.raw`SUMMARY:a\,b`],
    ["a\nb", String.raw`SUMMARY:a\nb`],
    ["a\r\nb", String.raw`SUMMARY:a\nb`],
    [String.raw`\;`, String.raw`SUMMARY:\\\;`],
  ])("escapes the TEXT value %j", (summary, expected) => {
    expect(lines(renderCalendar("x", [event({ summary })], NOW))).toContain(expected);
  });

  it("folds a 200-character line into 75, 74 and 51 characters, each continuation starting with a space", () => {
    // "X-WR-CALNAME:" is 13 characters, so a 187-character name makes a 200-character content line.
    const name = "n".repeat(187);
    const physical = calnameLines(renderCalendar(name, [], NOW));
    expect(physical.map((line) => line.length)).toEqual([75, 75, 52]);
    expect(physical[1]?.startsWith(" ")).toBe(true);
    expect(physical[2]?.startsWith(" ")).toBe(true);
    expect(unfold(physical)).toBe(`X-WR-CALNAME:${name}`);
  });

  it.each([
    ["accented characters", "é".repeat(60)],
    ["emoji", "😀".repeat(30)],
  ])("folds %s without splitting a character", (_label, name) => {
    const ics = renderCalendar(name, [], NOW);
    const physical = calnameLines(ics);
    expect(physical.length).toBeGreaterThan(1);
    expect(lines(ics).every((line) => octets(line) <= 75)).toBe(true);
    expect(ics).not.toContain("�");
    expect(unfold(physical)).toBe(`X-WR-CALNAME:${name}`);
  });

  it("replaces a control character in SUMMARY, DESCRIPTION or the calendar name with a space, and keeps a tab", () => {
    const ics = renderCalendar("a\u0001b", [event({ summary: "a\u0001b\u001bc", description: "d\u007fe\u0000f" })], NOW);
    expect(lines(ics)).toContain("SUMMARY:a b c");
    expect(lines(ics)).toContain("DESCRIPTION:d e f");
    expect(lines(ics)).toContain("X-WR-CALNAME:a b");
    // Only the CRLF line endings may remain: no other C0 control character and no DEL.
    expect(ics.replaceAll("\r\n", "")).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
    expect(lines(renderCalendar("x", [event({ summary: "a\tb" })], NOW))).toContain("SUMMARY:a\tb");
  });

  it("throws InvalidInputError for a start that is not a real day, or an end that is not after the start", () => {
    expect(() => renderCalendar("x", [event({ start: "2026-02-30" })], NOW)).toThrow(InvalidInputError);
    expect(() => renderCalendar("x", [event({ start: "2026-1-5" })], NOW)).toThrow(InvalidInputError);
    expect(() => renderCalendar("x", [event({ endExclusive: "2026-12-15" })], NOW)).toThrow(InvalidInputError);
  });
});

describe("rule 4: collectCalendarEvents", () => {
  it("turns an OPEN milestone with a due date into an all-day event with those values", async () => {
    const listMilestones = vi.fn(async () => [milestone()]);
    const result = await collectCalendarEvents(gateways({ listMilestones }), { repos: ["open-project/web"], boards: [] });
    expect(result).toEqual({
      events: [
        {
          uid: "milestone-MI_1@open-project",
          summary: "Milestone: v1.0 (open-project/web)",
          description: "4 open, 6 closed.",
          url: "https://github.com/open-project/web/milestone/3",
          start: "2026-12-15",
          endExclusive: "2026-12-16",
        },
      ],
      skipped: [],
    });
  });

  it("leaves out a milestone without a due date, and one that is not OPEN", async () => {
    const listMilestones = vi.fn(async () => [
      milestone({ id: "MI_none", dueOn: null }),
      milestone({ id: "MI_closed", state: "CLOSED" }),
      milestone({ id: "MI_dated" }),
    ]);
    const result = await collectCalendarEvents(gateways({ listMilestones }), { repos: ["open-project/web"], boards: [] });
    expect(result.events.map((e) => e.uid)).toEqual(["milestone-MI_dated@open-project"]);
  });

  it("reads up to 500 OPEN milestones per repository, past the first page of 100", async () => {
    const listMilestones = vi.fn(async () => []);
    await collectCalendarEvents(gateways({ listMilestones }), { repos: ["open-project/web"], boards: [] });
    expect(listMilestones).toHaveBeenCalledWith("open-project", "web", "OPEN", 500);
  });

  it("gives a 14-day iteration an all-day event from its first day to the day after its last, across a month end", async () => {
    const findProject = vi.fn(async () => PROJECT);
    const getProjectFields = vi.fn(async () => [
      iterationField([
        { id: "IT_1", title: "Sprint 1", startDate: "2026-12-07", duration: 14 },
        { id: "IT_2", title: "Sprint 2", startDate: "2026-12-25", duration: 14 },
      ]),
    ]);
    const result = await collectCalendarEvents(gateways({ findProject, getProjectFields }), { repos: [], boards: ["open-project/2"] });
    expect(findProject).toHaveBeenCalledWith("open-project", 2);
    expect(result.events).toEqual([
      {
        uid: "iteration-IT_1@open-project",
        summary: "Iteration: Sprint 1 (Web board)",
        description: "Web board on GitHub",
        url: PROJECT.url,
        start: "2026-12-07",
        endExclusive: "2026-12-21",
      },
      {
        uid: "iteration-IT_2@open-project",
        summary: "Iteration: Sprint 2 (Web board)",
        description: "Web board on GitHub",
        url: PROJECT.url,
        start: "2026-12-25",
        endExclusive: "2027-01-08",
      },
    ]);
  });

  it("reads every ITERATION field of a board, so a Sprint field and a Release field both count", async () => {
    const getProjectFields = vi.fn(async () => [
      iterationField([{ id: "IT_1", title: "Sprint 1", startDate: "2026-12-07", duration: 14 }]),
      { ...iterationField([{ id: "REL_1", title: "Release 1", startDate: "2027-01-04", duration: 28 }]), id: "PVTIF_2", name: "Release" },
    ]);
    const result = await collectCalendarEvents(gateways({ findProject: vi.fn(async () => PROJECT), getProjectFields }), {
      repos: [],
      boards: ["open-project/2"],
    });
    expect(result.events.map((event) => event.uid)).toEqual(["iteration-IT_1@open-project", "iteration-REL_1@open-project"]);
  });

  it("gives a board with no ITERATION field no events and no skipped sources", async () => {
    const findProject = vi.fn(async () => PROJECT);
    const getProjectFields = vi.fn(async (): Promise<ProjectField[]> => [{ id: "PVTF_9", name: "Size", dataType: "NUMBER" }]);
    const result = await collectCalendarEvents(gateways({ findProject, getProjectFields }), { repos: [], boards: ["open-project/2"] });
    expect(result).toEqual({ events: [], skipped: [] });
  });

  it("leaves out an iteration with an invalid start day or a length below one day", async () => {
    const getProjectFields = vi.fn(async () => [
      iterationField([
        { id: "IT_bad_day", title: "Bad day", startDate: "2026-02-30", duration: 14 },
        { id: "IT_zero", title: "Zero", startDate: "2026-03-01", duration: 0 },
        { id: "IT_ok", title: "Good", startDate: "2026-03-02", duration: 7 },
      ]),
    ]);
    const result = await collectCalendarEvents(gateways({ findProject: vi.fn(async () => PROJECT), getProjectFields }), {
      repos: [],
      boards: ["open-project/2"],
    });
    expect(result.events.map((e) => e.uid)).toEqual(["iteration-IT_ok@open-project"]);
  });

  it("leaves out an iteration whose length is out of range or whose last day is not a real day, and still renders the others", async () => {
    const getProjectFields = vi.fn(async () => [
      iterationField([
        { id: "IT_huge", title: "Huge", startDate: "2026-03-01", duration: 1e12 },
        { id: "IT_long", title: "Too long", startDate: "2026-03-01", duration: 3651 },
        { id: "IT_fraction", title: "Fraction", startDate: "2026-03-01", duration: 1.5 },
        { id: "IT_year", title: "Year end", startDate: "9999-12-30", duration: 14 },
        { id: "IT_max", title: "Longest", startDate: "2026-03-01", duration: 3650 },
        { id: "IT_ok", title: "Good", startDate: "2026-03-02", duration: 7 },
      ]),
    ]);
    const result = await collectCalendarEvents(gateways({ findProject: vi.fn(async () => PROJECT), getProjectFields }), {
      repos: [],
      boards: ["open-project/2"],
    });
    expect(result.events.map((e) => e.uid)).toEqual(["iteration-IT_max@open-project", "iteration-IT_ok@open-project"]);
    expect(() => renderCalendar("x", result.events, NOW)).not.toThrow();
  });

  it("keeps the 60 most recent iterations of a board", async () => {
    const day = (offset: number) => new Date(Date.UTC(2026, 0, 5 + 14 * offset)).toISOString().slice(0, 10);
    const iterations = Array.from({ length: 70 }, (_, i) => ({ id: `IT_${i}`, title: `Sprint ${i}`, startDate: day(i), duration: 14 }));
    const result = await collectCalendarEvents(
      gateways({ findProject: vi.fn(async () => PROJECT), getProjectFields: vi.fn(async () => [iterationField(iterations)]) }),
      { repos: [], boards: ["open-project/2"] },
    );
    expect(result.events).toHaveLength(60);
    expect(result.events[0]?.uid).toBe("iteration-IT_10@open-project");
    expect(result.events.at(-1)?.uid).toBe("iteration-IT_69@open-project");
  });

  it("skips a repository or board that is not found, lists its reference, and still returns the rest", async () => {
    const listMilestones = vi.fn(async (owner: string, name: string) => {
      if (name === "gone") throw new NotFoundError(`Repository ${owner}/${name}`);
      return [milestone()];
    });
    const findProject = vi.fn(async (owner: string, number: number) => {
      if (number === 9) throw new NotFoundError(`Project ${owner}#${number}`);
      return PROJECT;
    });
    const getProjectFields = vi.fn(async () => [iterationField([{ id: "IT_1", title: "Sprint 1", startDate: "2026-12-07", duration: 14 }])]);
    const result = await collectCalendarEvents(gateways({ listMilestones, findProject, getProjectFields }), {
      repos: ["open-project/gone", "open-project/web"],
      boards: ["open-project/9", "open-project/2"],
    });
    expect(result.skipped).toEqual(["open-project/gone", "open-project/9"]);
    expect(result.skipped.join("\n")).not.toContain("not found");
    expect(result.events.map((e) => e.uid)).toEqual(["iteration-IT_1@open-project", "milestone-MI_1@open-project"]);
  });

  it("skips a source whose error message says it is not accessible", async () => {
    const listMilestones = vi.fn(async () => {
      throw new Error("Repository is not accessible to this token");
    });
    const result = await collectCalendarEvents(gateways({ listMilestones }), { repos: ["open-project/private"], boards: [] });
    expect(result).toEqual({ events: [], skipped: ["open-project/private"] });
  });

  it("skips a source GitHub refuses for permission reasons: a FORBIDDEN GraphQL error (such as SAML enforcement) or a 403", async () => {
    const listMilestones = vi.fn(async (_owner: string, name: string) => {
      if (name === "saml") throw new GraphQLRequestError("FORBIDDEN", "Resource protected by organization SAML enforcement", 200);
      if (name === "forbidden") throw new GitHubRequestError(403, "GitHub refused this request");
      return [milestone()];
    });
    const result = await collectCalendarEvents(gateways({ listMilestones }), {
      repos: ["open-project/saml", "open-project/forbidden", "open-project/web"],
      boards: [],
    });
    expect(result.skipped).toEqual(["open-project/saml", "open-project/forbidden"]);
    expect(result.events.map((e) => e.uid)).toEqual(["milestone-MI_1@open-project"]);
  });

  it("skips a source that GitHub answers with a GraphQL NOT_FOUND, as it skips NotFoundError", async () => {
    const listMilestones = vi.fn(async () => {
      throw new GraphQLRequestError("NOT_FOUND", "Could not resolve to a Repository", 200);
    });
    const result = await collectCalendarEvents(gateways({ listMilestones }), { repos: ["open-project/gone"], boards: [] });
    expect(result).toEqual({ events: [], skipped: ["open-project/gone"] });
  });

  it.each([
    ["a GraphQL RATE_LIMITED error", new GraphQLRequestError("RATE_LIMITED", "API rate limit exceeded", 200)],
    ["a 429", new GitHubRequestError(429, "GitHub rate limit reached", 60)],
    ["a 403 whose message mentions a rate limit", new GitHubRequestError(403, "You have exceeded a secondary rate limit")],
  ])("rethrows %s, because a spent rate limit is not a skipped source", async (_label, error) => {
    const listMilestones = vi.fn(async () => {
      throw error;
    });
    await expect(collectCalendarEvents(gateways({ listMilestones }), { repos: ["open-project/web"], boards: [] })).rejects.toBe(error);
  });

  it("rethrows any other error", async () => {
    const listMilestones = vi.fn(async () => {
      throw new Error("GitHub answered 500");
    });
    await expect(collectCalendarEvents(gateways({ listMilestones }), { repos: ["open-project/web"], boards: [] })).rejects.toThrow(
      "GitHub answered 500",
    );
  });

  it("reads the sources in batches of four: at most four calls are in flight, and every source is still read", async () => {
    let inFlight = 0;
    let most = 0;
    const listMilestones = vi.fn(async (_owner: string, _name: string) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return [milestone()];
    });
    const repos = Array.from({ length: 10 }, (_, i) => `open-project/repo-${i}`);
    const result = await collectCalendarEvents(gateways({ listMilestones }), { repos, boards: [] });
    expect(most).toBe(4);
    expect(listMilestones.mock.calls.map(([, name]) => name).sort()).toEqual(repos.map((ref) => ref.split("/")[1]).sort());
    expect(result.skipped).toEqual([]);
  });

  it("rejects a malformed reference with InvalidInputError", async () => {
    await expect(collectCalendarEvents(gateways({}), { repos: ["not a repo"], boards: [] })).rejects.toThrow(InvalidInputError);
  });

  it("answers empty sources without calling any gateway", async () => {
    const listMilestones = vi.fn(async () => []);
    const findProject = vi.fn(async () => PROJECT);
    const result = await collectCalendarEvents(gateways({ listMilestones, findProject }), { repos: [], boards: [] });
    expect(result).toEqual({ events: [], skipped: [] });
    expect(listMilestones).not.toHaveBeenCalled();
    expect(findProject).not.toHaveBeenCalled();
  });

  it("orders events by start day, then summary, and lists an event once when two sources give the same uid", async () => {
    const listMilestones = vi.fn(async () => [
      milestone({ id: "MI_z", title: "Zeta", dueOn: "2026-12-20T00:00:00Z" }),
      milestone({ id: "MI_a", title: "Alpha", dueOn: "2026-12-20T00:00:00Z" }),
    ]);
    const getProjectFields = vi.fn(async () => [iterationField([{ id: "IT_1", title: "Sprint 1", startDate: "2026-12-01", duration: 7 }])]);
    const result = await collectCalendarEvents(gateways({ listMilestones, findProject: vi.fn(async () => PROJECT), getProjectFields }), {
      repos: ["open-project/web", "open-project/web"],
      boards: ["open-project/2", "open-project/2"],
    });
    expect(result.events.map((e) => e.summary)).toEqual([
      "Iteration: Sprint 1 (Web board)",
      "Milestone: Alpha (open-project/web)",
      "Milestone: Zeta (open-project/web)",
    ]);
  });
});
