import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HANDLED_EVENTS } from "./normalize";

// The events block in docs/github-app-setup.md must list exactly the events the code handles (DESIGN.md 7.2).
// Format the docs owner keeps: one event per bullet, with the event name in backticks as the first word,
// between the markers below. Example: "- `issues` (existing actions)".
const DOC = new URL("../../../docs/github-app-setup.md", import.meta.url);
const START = "<!-- events:start -->";
const END = "<!-- events:end -->";

function documentedEvents(markdown: string): string[] | null {
  const from = markdown.indexOf(START);
  const to = markdown.indexOf(END);
  if (from === -1 || to === -1 || to < from) return null;
  const block = markdown.slice(from + START.length, to);
  return [...block.matchAll(/^\s*[-*]\s+`([a-z0-9_]+)`/gm)].map((m) => m[1]!);
}

describe("docs/github-app-setup.md events list", () => {
  const markdown = readFileSync(DOC, "utf8");
  const documented = documentedEvents(markdown);

  it("has an events block between the markers", () => {
    expect(documented, "events:start and events:end markers, with one bullet per event").not.toBeNull();
    expect(documented!.length).toBeGreaterThan(0);
  });

  it("lists each event once", () => {
    expect(new Set(documented!).size).toBe(documented!.length);
  });

  it("equals HANDLED_EVENTS, in either order", () => {
    expect([...documented!].sort()).toEqual([...HANDLED_EVENTS].sort());
  });

  it("does not list deployment_status, which is not subscribed (DESIGN.md D39)", () => {
    expect(documented ?? []).not.toContain("deployment_status");
  });
});

describe("documentedEvents parser", () => {
  it("reads only bullets inside the markers", () => {
    const md = ["- `outside`", START, "- `issues` (existing)", "* `label`", "text `not_a_bullet`", END, "- `after`"].join("\n");
    expect(documentedEvents(md)).toEqual(["issues", "label"]);
  });

  it("returns null when a marker is missing", () => {
    expect(documentedEvents("- `issues`")).toBeNull();
    expect(documentedEvents(`${END}\n${START}`)).toBeNull();
  });
});
