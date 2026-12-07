import { describe, expect, it } from "vitest";
import { matchRoute, parseTrackerRoutes, routeExists, routeKeyOf } from "./routes";
import type { ExternalTicket, TrackerRoute } from "./types";

const ISSUE_ROUTE: TrackerRoute = {
  provider: "jira",
  project: "PHQ",
  kind: "issue",
  repository: "acme/widgets",
  githubProject: null,
  initialStatus: null,
  discussionCategory: null,
  requireLabel: null,
  issueTypes: null,
  allowPublic: false,
  syncStatus: false,
  syncComments: false,
};

describe("routeKeyOf and routeExists (D-route)", () => {
  it("builds the key from provider, project, kind, repository and board, with empty parts for nulls", () => {
    expect(routeKeyOf(ISSUE_ROUTE)).toBe("jira|PHQ|issue|acme/widgets|");
    expect(routeKeyOf({ ...ISSUE_ROUTE, kind: "draft", repository: null, githubProject: { owner: "acme", number: 3 } })).toBe(
      "jira|PHQ|draft||acme/3",
    );
    expect(
      routeKeyOf({ ...ISSUE_ROUTE, provider: "bridge", project: "OPS", kind: "discussion", discussionCategory: "Q&A" }),
    ).toBe("bridge|OPS|discussion|acme/widgets|");
  });

  it("differs when the board or the repository differs, and ignores settings that name no target", () => {
    expect(routeKeyOf({ ...ISSUE_ROUTE, githubProject: { owner: "acme", number: 3 } })).not.toBe(routeKeyOf(ISSUE_ROUTE));
    expect(routeKeyOf({ ...ISSUE_ROUTE, repository: "acme/other" })).not.toBe(routeKeyOf(ISSUE_ROUTE));
    expect(routeKeyOf({ ...ISSUE_ROUTE, allowPublic: true, syncStatus: true, requireLabel: "ops" })).toBe(routeKeyOf(ISSUE_ROUTE));
  });

  it("finds a configured route by its key, and no longer finds it once the route is removed", () => {
    const key = routeKeyOf(ISSUE_ROUTE);
    expect(routeExists([ISSUE_ROUTE], key)).toBe(true);
    expect(routeExists([], key)).toBe(false);
    expect(routeExists([{ ...ISSUE_ROUTE, project: "OPS" }], key)).toBe(false);
  });
});

const BOTH = { jira: true, linear: true, bridge: false };
const JIRA_ONLY = { jira: true, linear: false, bridge: false };
const ALL = { jira: true, linear: true, bridge: true };
const BRIDGE_ONLY = { jira: false, linear: false, bridge: true };

function raw(entries: unknown[]): string {
  return JSON.stringify(entries);
}

function parseOne(entry: object, enabled = BOTH): TrackerRoute {
  const [route] = parseTrackerRoutes(raw([entry]), enabled);
  if (!route) throw new Error("expected one route");
  return route;
}

function ticket(over: Partial<Pick<ExternalTicket, "projectKey" | "labels" | "issueType">> = {}) {
  return { projectKey: "PHQ", labels: ["ops"], issueType: "Task", ...over };
}

describe("parseTrackerRoutes: syncComments (D68)", () => {
  it("is off unless set, takes true, and refuses anything but a boolean", () => {
    const base = { provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets" };
    expect(parseOne(base).syncComments).toBe(false);
    expect(parseOne({ ...base, syncComments: true }).syncComments).toBe(true);
    expect(() => parseOne({ ...base, syncComments: "yes" })).toThrow(/syncComments/);
  });
  it("does not change the route's key, so turning it on keeps existing links", () => {
    expect(routeKeyOf({ ...ISSUE_ROUTE, syncComments: true })).toBe(routeKeyOf(ISSUE_ROUTE));
  });
});

describe("parseTrackerRoutes", () => {
  it("returns no routes when the setting is unset, empty or whitespace", () => {
    expect(parseTrackerRoutes(undefined, BOTH)).toEqual([]);
    expect(parseTrackerRoutes("", BOTH)).toEqual([]);
    expect(parseTrackerRoutes("  \n ", BOTH)).toEqual([]);
  });

  it("parses a valid route of each kind with every field set", () => {
    const routes = parseTrackerRoutes(
      raw([
        { provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets" },
        { provider: "jira", project: "PHQ", kind: "draft", githubProject: { owner: "acme", number: 3 }, initialStatus: "Todo" },
        { provider: "linear", project: "ENG", kind: "discussion", repository: "acme/widgets", discussionCategory: "Ideas" },
      ]),
      BOTH,
    );
    expect(routes).toStrictEqual([
      {
        provider: "jira",
        project: "PHQ",
        kind: "issue",
        repository: "acme/widgets",
        githubProject: null,
        initialStatus: null,
        discussionCategory: null,
        requireLabel: null,
        issueTypes: null,
        allowPublic: false,
        syncStatus: false,
        syncComments: false,
      },
      {
        provider: "jira",
        project: "PHQ",
        kind: "draft",
        repository: null,
        githubProject: { owner: "acme", number: 3 },
        initialStatus: "Todo",
        discussionCategory: null,
        requireLabel: null,
        issueTypes: null,
        allowPublic: false,
        syncStatus: false,
        syncComments: false,
      },
      {
        provider: "linear",
        project: "ENG",
        kind: "discussion",
        repository: "acme/widgets",
        githubProject: null,
        initialStatus: null,
        discussionCategory: "Ideas",
        requireLabel: null,
        issueTypes: null,
        allowPublic: false,
        syncStatus: false,
        syncComments: false,
      },
    ]);
  });

  it("applies the optional settings when they are given", () => {
    const route = parseOne({
      provider: "jira",
      project: "PHQ",
      kind: "issue",
      repository: "acme/widgets",
      githubProject: { owner: "acme", number: 9 },
      initialStatus: "In progress",
      requireLabel: "open-project",
      issueTypes: ["Bug", "Task"],
      allowPublic: true,
      syncStatus: true,
      syncComments: false,
    });
    expect(route).toMatchObject({
      githubProject: { owner: "acme", number: 9 },
      initialStatus: "In progress",
      requireLabel: "open-project",
      issueTypes: ["Bug", "Task"],
      allowPublic: true,
      syncStatus: true,
      syncComments: false,
    });
  });

  it("upper-cases the project key", () => {
    expect(parseOne({ provider: "jira", project: "phq", kind: "issue", repository: "acme/widgets" }).project).toBe("PHQ");
  });

  it("names the index of an entry that is not a JSON array", () => {
    expect(() => parseTrackerRoutes('{"provider":"jira"}', BOTH)).toThrow("TRACKER_ROUTES must be a JSON array");
    expect(() => parseTrackerRoutes("not json", BOTH)).toThrow("TRACKER_ROUTES must be a JSON array");
  });

  it.each<[string, unknown[], string]>([
    ["an entry that is not an object", ["jira"], "TRACKER_ROUTES[0]: must be an object"],
    [
      "an unknown key",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", colour: "red" }],
      'TRACKER_ROUTES[0]: unknown setting "colour"',
    ],
    [
      "a provider that is neither jira nor linear",
      [{ provider: "github", project: "PHQ", kind: "issue", repository: "acme/widgets" }],
      'TRACKER_ROUTES[0]: provider must be "jira", "linear" or "bridge"',
    ],
    [
      "a project key that is not a key",
      [{ provider: "jira", project: "1-PHQ", kind: "issue", repository: "acme/widgets" }],
      "TRACKER_ROUTES[0]: project must be a Jira project key or Linear team key",
    ],
    [
      "an unknown kind",
      [{ provider: "jira", project: "PHQ", kind: "pr", repository: "acme/widgets" }],
      'TRACKER_ROUTES[0]: kind must be "issue", "draft" or "discussion"',
    ],
    [
      "an issue without a repository",
      [{ provider: "jira", project: "PHQ", kind: "issue" }],
      "TRACKER_ROUTES[0]: repository must be owner/name",
    ],
    [
      "a repository that is not owner/name",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "widgets" }],
      "TRACKER_ROUTES[0]: repository must be owner/name",
    ],
    [
      "a draft with a repository",
      [{ provider: "jira", project: "PHQ", kind: "draft", repository: "acme/widgets", githubProject: { owner: "acme", number: 1 } }],
      "TRACKER_ROUTES[0]: repository must be absent for draft",
    ],
    [
      "a draft without githubProject",
      [{ provider: "jira", project: "PHQ", kind: "draft" }],
      "TRACKER_ROUTES[0]: githubProject is required for draft",
    ],
    [
      "a discussion with githubProject",
      [{ provider: "jira", project: "PHQ", kind: "discussion", repository: "acme/widgets", discussionCategory: "Ideas", githubProject: { owner: "acme", number: 1 } }],
      "TRACKER_ROUTES[0]: githubProject must be null for discussion",
    ],
    [
      "a githubProject owner that is not a login",
      [{ provider: "jira", project: "PHQ", kind: "draft", githubProject: { owner: "bad_owner", number: 1 } }],
      "TRACKER_ROUTES[0]: githubProject.owner must be a GitHub login",
    ],
    [
      "a githubProject number that is not positive",
      [{ provider: "jira", project: "PHQ", kind: "draft", githubProject: { owner: "acme", number: 0 } }],
      "TRACKER_ROUTES[0]: githubProject.number must be a positive integer",
    ],
    [
      "a githubProject with an unknown key",
      [{ provider: "jira", project: "PHQ", kind: "draft", githubProject: { owner: "acme", number: 1, title: "x" } }],
      'TRACKER_ROUTES[0]: githubProject has unknown setting "title"',
    ],
    [
      "an initialStatus without githubProject",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", initialStatus: "Todo" }],
      "TRACKER_ROUTES[0]: initialStatus needs githubProject",
    ],
    [
      "an initialStatus that is empty",
      [{ provider: "jira", project: "PHQ", kind: "draft", githubProject: { owner: "acme", number: 1 }, initialStatus: "" }],
      "TRACKER_ROUTES[0]: initialStatus must be a string of 1 to 80 characters",
    ],
    [
      "an initialStatus longer than 80 characters",
      [{ provider: "jira", project: "PHQ", kind: "draft", githubProject: { owner: "acme", number: 1 }, initialStatus: "x".repeat(81) }],
      "TRACKER_ROUTES[0]: initialStatus must be a string of 1 to 80 characters",
    ],
    [
      "a discussion without a category",
      [{ provider: "jira", project: "PHQ", kind: "discussion", repository: "acme/widgets" }],
      "TRACKER_ROUTES[0]: discussionCategory is required for discussion",
    ],
    [
      "a category on an issue",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", discussionCategory: "Ideas" }],
      "TRACKER_ROUTES[0]: discussionCategory is only for discussion",
    ],
    [
      "an empty requireLabel",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", requireLabel: "" }],
      "TRACKER_ROUTES[0]: requireLabel must be a string of 1 to 255 characters",
    ],
    [
      "issueTypes on linear",
      [{ provider: "linear", project: "ENG", kind: "issue", repository: "acme/widgets", issueTypes: ["Bug"] }],
      "TRACKER_ROUTES[0]: issueTypes is only for jira",
    ],
    [
      "an empty issueTypes list",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", issueTypes: [] }],
      "TRACKER_ROUTES[0]: issueTypes must be an array of 1 to 20 names",
    ],
    [
      "more than 20 issueTypes",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", issueTypes: Array.from({ length: 21 }, (_, n) => `T${n}`) }],
      "TRACKER_ROUTES[0]: issueTypes must be an array of 1 to 20 names",
    ],
    [
      "an issue type name longer than 80 characters",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", issueTypes: ["x".repeat(81)] }],
      "TRACKER_ROUTES[0]: issueTypes entries must be a string of 1 to 80 characters",
    ],
    [
      "a non-boolean allowPublic",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", allowPublic: "yes" }],
      "TRACKER_ROUTES[0]: allowPublic must be true or false",
    ],
    [
      "a null syncStatus",
      [{ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", syncStatus: null }],
      "TRACKER_ROUTES[0]: syncStatus must be true or false",
    ],
  ])("throws for %s, naming the index", (_label, entries, message) => {
    expect(() => parseTrackerRoutes(raw(entries), BOTH)).toThrow(message);
  });

  it("names the index of the entry that is wrong, not the first one", () => {
    const good = { provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets" };
    expect(() => parseTrackerRoutes(raw([good, { ...good, project: "" }]), BOTH)).toThrow("TRACKER_ROUTES[1]:");
  });

  it("refuses a route for a provider that is not configured even when the rest is valid", () => {
    expect(() =>
      parseTrackerRoutes(raw([{ provider: "linear", project: "ENG", kind: "issue", repository: "acme/widgets" }]), JIRA_ONLY),
    ).toThrow("TRACKER_ROUTES[0]: linear is not configured");
  });
});

describe("matchRoute", () => {
  it("returns the first route that matches, so order decides", () => {
    const routes = parseTrackerRoutes(
      raw([
        { provider: "jira", project: "PHQ", kind: "issue", repository: "acme/first" },
        { provider: "jira", project: "PHQ", kind: "issue", repository: "acme/second" },
      ]),
      BOTH,
    );
    expect(matchRoute(routes, "jira", ticket())?.repository).toBe("acme/first");
  });

  it("returns null when no route matches the project or the provider", () => {
    const routes = [parseOne({ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets" })];
    expect(matchRoute(routes, "jira", ticket({ projectKey: "OPS" }))).toBeNull();
    expect(matchRoute(routes, "linear", ticket())).toBeNull();
    expect(matchRoute([], "jira", ticket())).toBeNull();
  });

  it("matches the project key case-insensitively", () => {
    const routes = [parseOne({ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets" })];
    expect(matchRoute(routes, "jira", ticket({ projectKey: "phq" }))).not.toBeNull();
  });

  it("requires a matching label, compared case-insensitively", () => {
    const route = parseOne({ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", requireLabel: "Open-Project" });
    expect(matchRoute([route], "jira", ticket({ labels: ["open-project", "x"] }))).not.toBeNull();
    expect(matchRoute([route], "jira", ticket({ labels: ["ops"] }))).toBeNull();
    expect(matchRoute([route], "jira", ticket({ labels: [] }))).toBeNull();
  });

  it("accepts only the listed issue types, compared case-insensitively", () => {
    const route = parseOne({ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets", issueTypes: ["Bug", "Task"] });
    expect(matchRoute([route], "jira", ticket({ issueType: "bug" }))).not.toBeNull();
    expect(matchRoute([route], "jira", ticket({ issueType: "Story" }))).toBeNull();
    expect(matchRoute([route], "jira", ticket({ issueType: null }))).toBeNull();
  });

  it("accepts every issue type when the route lists none", () => {
    const route = parseOne({ provider: "jira", project: "PHQ", kind: "issue", repository: "acme/widgets" });
    expect(matchRoute([route], "jira", ticket({ issueType: null }))).not.toBeNull();
  });
});

describe("parseTrackerRoutes: the bridge", () => {
  const bridgeRoute = (over: object = {}) => ({ provider: "bridge", project: "ops-board", kind: "issue", repository: "acme/widgets", ...over });

  it("accepts a bridge route with free-text project keys, stored upper case", () => {
    expect(parseOne(bridgeRoute(), ALL)).toMatchObject({ provider: "bridge", project: "OPS-BOARD", kind: "issue" });
    expect(parseOne(bridgeRoute({ project: "asana_7" }), ALL).project).toBe("ASANA_7");
    expect(parseOne(bridgeRoute({ project: "a".repeat(64) }), ALL).project).toBe("A".repeat(64));
  });

  it("accepts a project key that starts with a digit, which Jira and Linear refuse", () => {
    expect(parseOne(bridgeRoute({ project: "7up" }), ALL).project).toBe("7UP");
  });

  it.each([
    ["a space", "ops board"],
    ["a dot", "ops.board"],
    ["a slash", "ops/board"],
    ["65 characters", "a".repeat(65)],
    ["an empty key", ""],
  ])("refuses a bridge project with %s", (_label, project) => {
    expect(() => parseTrackerRoutes(raw([bridgeRoute({ project })]), ALL)).toThrow(
      "TRACKER_ROUTES[0]: project must be letters, digits, _ and - (at most 64)",
    );
  });

  it("accepts issue types and a required label for the bridge", () => {
    const route = parseOne(bridgeRoute({ issueTypes: ["Task"], requireLabel: "open" }), ALL);
    expect(route).toMatchObject({ issueTypes: ["Task"], requireLabel: "open" });
    expect(matchRoute([route], "bridge", ticket({ projectKey: "OPS-BOARD", labels: ["Open"] }))).not.toBeNull();
    expect(matchRoute([route], "bridge", ticket({ projectKey: "OPS-BOARD", labels: ["other"] }))).toBeNull();
  });

  it("refuses a bridge route when the bridge is not configured", () => {
    expect(() => parseTrackerRoutes(raw([bridgeRoute()]), BOTH)).toThrow("TRACKER_ROUTES[0]: bridge is not configured");
  });

  it("accepts a bridge route alone, and matches only bridge tickets for it", () => {
    const routes = parseTrackerRoutes(raw([bridgeRoute()]), BRIDGE_ONLY);
    expect(matchRoute(routes, "bridge", ticket({ projectKey: "OPS-BOARD" }))).not.toBeNull();
    expect(matchRoute(routes, "jira", ticket({ projectKey: "OPS-BOARD" }))).toBeNull();
  });

  it("refuses issue types on linear, as before", () => {
    expect(() =>
      parseTrackerRoutes(raw([{ provider: "linear", project: "ENG", kind: "issue", repository: "acme/widgets", issueTypes: ["Bug"] }]), ALL),
    ).toThrow("TRACKER_ROUTES[0]: issueTypes is only for jira and bridge");
  });
});
