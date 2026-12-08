import { describe, expect, it } from "vitest";
import { clearRecent, NO_RECENT, readRecent, recordVisit, withVisit } from "./recent";
import { parseRoute } from "./router";

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

describe("recent places", () => {
  it("remembers the last owner, repository and board, newest place first, without repeats", () => {
    const store = memory();
    recordVisit(parseRoute("#/projects/acme/3/board"), store);
    recordVisit(parseRoute("#/repos/acme/widgets/issues"), store);
    recordVisit(parseRoute("#/pulls/acme/widgets/7"), store);
    const recent = recordVisit(parseRoute("#/projects/acme/3/sprint"), store);
    expect(recent.owner).toBe("acme");
    expect(recent.repo).toEqual({ owner: "acme", repo: "widgets" });
    expect(recent.project).toEqual({ owner: "acme", number: 3 });
    expect(recent.places).toEqual([
      { kind: "project", owner: "acme", number: 3 },
      { kind: "repo", owner: "acme", repo: "widgets" },
    ]);
    expect(readRecent(store)).toEqual(recent);
  });

  it("keeps addresses only: nothing but owners, repository names and project numbers is stored", () => {
    const store = memory();
    recordVisit(parseRoute("#/issues/acme/widgets/41"), store);
    expect(JSON.parse([...store.data.values()][0] ?? "{}")).toEqual({
      owner: "acme",
      repo: { owner: "acme", repo: "widgets" },
      project: null,
      places: [{ kind: "repo", owner: "acme", repo: "widgets" }],
    });
  });

  it("keeps six places at most, and pages without an owner change nothing", () => {
    let recent = NO_RECENT;
    for (let n = 1; n <= 8; n++) recent = withVisit(recent, parseRoute(`#/projects/acme/${n}`));
    expect(recent.places).toHaveLength(6);
    expect(recent.places[0]).toEqual({ kind: "project", owner: "acme", number: 8 });
    expect(withVisit(recent, parseRoute("#/calendar"))).toBe(recent);
    expect(withVisit(recent, parseRoute("#/settings"))).toBe(recent);
  });

  it("reads nothing from missing, broken or foreign storage, and clears on request", () => {
    expect(readRecent(null)).toEqual(NO_RECENT);
    expect(readRecent(memory({ "open.project:recent": "{not json" }))).toEqual(NO_RECENT);
    expect(readRecent(memory({ "open.project:recent": JSON.stringify({ owner: 5, repo: "x", places: [{ kind: "repo" }, 3, { kind: "project", owner: "a", number: -1 }] }) }))).toEqual(NO_RECENT);
    const store = memory();
    recordVisit(parseRoute("#/orgs/acme"), store);
    clearRecent(store);
    expect(readRecent(store)).toEqual(NO_RECENT);
  });
});
