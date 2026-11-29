import { describe, expect, it } from "vitest";
import { parseIssueFilter, formatIssueFilter, hashQuery } from "./pages/repo/view-model";
import { parseQueueFilter, formatQueueFilter } from "./pages/pulls/view-model";
import { keepIfSame, watchHashQuery } from "./router";

function fakeLocation(initial: string) {
  const target = new EventTarget();
  let hash = initial;
  return {
    target,
    current: () => hash,
    navigate(next: string) {
      hash = next;
      target.dispatchEvent(new Event("hashchange"));
    },
  };
}

describe("watchHashQuery", () => {
  it("clears the issue filter when the plain Issues tab link drops the milestone query", () => {
    const loc = fakeLocation("#/repos/o/r/issues?milestone=3");
    let filter = parseIssueFilter(hashQuery(loc.current()));
    const before = formatIssueFilter(filter);
    expect(before).toContain("milestone=3");
    watchHashQuery(
      (hash) => parseIssueFilter(hashQuery(hash)),
      (next) => (filter = keepIfSame(filter, next, formatIssueFilter)),
      loc.target,
      loc.current,
    );
    loc.navigate("#/repos/o/r/issues");
    expect(formatIssueFilter(filter)).toBe(formatIssueFilter(parseIssueFilter("")));
    expect(formatIssueFilter(filter)).not.toContain("milestone");
  });

  it("re-reads the pull request queue filter from the address", () => {
    const loc = fakeLocation("#/repos/o/r/pulls?state=merged&base=staging");
    let filter = parseQueueFilter(loc.current());
    watchHashQuery(parseQueueFilter, (next) => (filter = keepIfSame(filter, next, formatQueueFilter)), loc.target, loc.current);
    loc.navigate("#/repos/o/r/pulls");
    expect(filter).toEqual({ state: "open", base: "", author: "" });
  });

  it("ignores a hashchange to another page, which unmounts this one", () => {
    const loc = fakeLocation("#/repos/o/r/issues?milestone=3");
    const applied: unknown[] = [];
    watchHashQuery((hash) => hash, (next) => applied.push(next), loc.target, loc.current);
    loc.navigate("#/repos/o/r/pulls");
    expect(applied).toEqual([]);
  });

  it("stops listening once unsubscribed", () => {
    const loc = fakeLocation("#/repos/o/r/issues");
    const applied: unknown[] = [];
    const stop = watchHashQuery((hash) => hash, (next) => applied.push(next), loc.target, loc.current);
    stop();
    loc.navigate("#/repos/o/r/issues?milestone=3");
    expect(applied).toEqual([]);
  });
});

describe("keepIfSame", () => {
  it("keeps the previous object when nothing changed, so the list does not reload", () => {
    const previous = parseQueueFilter("#/repos/o/r/pulls?state=merged");
    const next = parseQueueFilter("#/repos/o/r/pulls?state=merged");
    expect(keepIfSame(previous, next, formatQueueFilter)).toBe(previous);
  });
});
