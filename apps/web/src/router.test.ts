import { describe, expect, it } from "vitest";
import { formatRoute, parseRoute, type Route } from "./router";

const LEGACY_ID = "PVT_kwDOAAbcdEfg12";

const ROUTES: Route[] = [
  { name: "home" },
  { name: "owner", owner: "journey-to-code-org" },
  { name: "project", owner: "Potomac-Solutions", number: 3, view: "board" },
  { name: "project", owner: "journey-to-code-org", number: 12, view: "table" },
  { name: "project", owner: "journey-to-code-org", number: 1, view: "sprint" },
  { name: "project", owner: "journey-to-code-org", number: 1, view: "analytics" },
  { name: "project", owner: "journey-to-code-org", number: 1, view: "settings" },
  { name: "repo", owner: "potomac-solutions", repo: "potomac-hq", tab: "overview" },
  { name: "repo", owner: "potomac-solutions", repo: "potomac-hq", tab: "pulls" },
  { name: "repo", owner: "potomac-solutions", repo: "potomac-hq", tab: "discussions" },
  { name: "repo", owner: "potomac-solutions", repo: "potomac-hq", tab: "milestones" },
  { name: "repo", owner: "potomac-solutions", repo: "potomac-hq", tab: "labels" },
  { name: "repo", owner: "potomac-solutions", repo: "potomac-hq", tab: "release" },
  { name: "repo", owner: "potomac-solutions", repo: "potomac-hq", tab: "issues" },
  { name: "issue", owner: "potomac-solutions", repo: "potomac-hq", number: 2 },
  { name: "pull", owner: "potomac-solutions", repo: "potomac-hq", number: 104 },
  { name: "discussion", owner: "potomac-solutions", repo: "potomac-hq", number: 7 },
  { name: "legacy-project", projectId: LEGACY_ID },
];

describe("router round trips", () => {
  it.each(ROUTES.map((route) => [formatRoute(route), route] as const))("%s parses back to the same route", (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
  });

  it("formats each route to the documented hash form", () => {
    expect(formatRoute({ name: "home" })).toBe("#/");
    expect(formatRoute({ name: "owner", owner: "acme" })).toBe("#/orgs/acme");
    expect(formatRoute({ name: "project", owner: "acme", number: 4, view: "board" })).toBe("#/projects/acme/4/board");
    expect(formatRoute({ name: "repo", owner: "acme", repo: "web", tab: "release" })).toBe("#/repos/acme/web/release");
    expect(formatRoute({ name: "issue", owner: "acme", repo: "web", number: 9 })).toBe("#/issues/acme/web/9");
    expect(formatRoute({ name: "pull", owner: "acme", repo: "web", number: 9 })).toBe("#/pulls/acme/web/9");
    expect(formatRoute({ name: "discussion", owner: "acme", repo: "web", number: 9 })).toBe("#/discussions/acme/web/9");
  });
});

describe("parseRoute", () => {
  it("treats empty and root hashes as home", () => {
    expect(parseRoute("")).toEqual({ name: "home" });
    expect(parseRoute("#")).toEqual({ name: "home" });
    expect(parseRoute("#/")).toEqual({ name: "home" });
  });

  it("maps the legacy #/owner/PVT_... form to legacy-project", () => {
    expect(parseRoute(`#/journey-to-code-org/${LEGACY_ID}`)).toEqual({ name: "legacy-project", projectId: LEGACY_ID });
  });

  it("keeps an owner named projects on the legacy path when the second segment is a node id", () => {
    expect(parseRoute(`#/projects/${LEGACY_ID}`)).toEqual({ name: "legacy-project", projectId: LEGACY_ID });
  });

  it("defaults the project view to board and the repo tab to overview", () => {
    expect(parseRoute("#/projects/acme/5")).toEqual({ name: "project", owner: "acme", number: 5, view: "board" });
    expect(parseRoute("#/repos/acme/web")).toEqual({ name: "repo", owner: "acme", repo: "web", tab: "overview" });
  });

  it("ignores a query string", () => {
    expect(parseRoute("#/projects/acme/5/table?filter=status%3Atodo")).toEqual({
      name: "project",
      owner: "acme",
      number: 5,
      view: "table",
    });
  });

  it("decodes encoded segments", () => {
    expect(parseRoute("#/repos/acme/my%2Eweb")).toEqual({ name: "repo", owner: "acme", repo: "my.web", tab: "overview" });
  });

  it.each([
    ["#/nope"],
    ["#/projects/acme/0"],
    ["#/projects/acme/abc"],
    ["#/projects/acme/2147483648"],
    ["#/projects/acme/5/roadmap"],
    ["#/projects/bad_owner/5"],
    ["#/repos/acme/.."],
    ["#/repos/acme/web/wiki"],
    ["#/issues/acme/web"],
    ["#/issues/acme/web/x"],
    ["#/orgs/"],
    ["#/repos/acme//web"],
    ["#/repos/acme/%E0%A4%A"],
  ])("maps %s to not-found and keeps the path", (hash) => {
    expect(parseRoute(hash)).toEqual({ name: "not-found", path: hash });
  });

  it("round-trips not-found through formatRoute", () => {
    const route: Route = { name: "not-found", path: "#/nope/x" };
    expect(parseRoute(formatRoute(route))).toEqual(route);
  });
});
