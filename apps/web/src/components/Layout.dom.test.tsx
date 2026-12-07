// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { Route } from "../router";
import { Layout } from "./Layout";

afterEach(cleanup);

const CASES: [Route, string][] = [
  [{ name: "owner", owner: "acme" }, "Projects"],
  [{ name: "project", owner: "acme", number: 1, view: "board" }, "Projects"],
  [{ name: "project", owner: "acme", number: 1, view: "settings" }, "Projects"],
  [{ name: "project", owner: "acme", number: 1, view: "sprint" }, "Planning"],
  [{ name: "project", owner: "acme", number: 1, view: "analytics" }, "Planning"],
  [{ name: "repo", owner: "acme", repo: "app", tab: "issues" }, "Repos"],
  [{ name: "issue", owner: "acme", repo: "app", number: 3 }, "Repos"],
  [{ name: "repo", owner: "acme", repo: "app", tab: "pulls" }, "Pull requests"],
  [{ name: "pull", owner: "acme", repo: "app", number: 4 }, "Pull requests"],
  [{ name: "repo", owner: "acme", repo: "app", tab: "discussions" }, "Discussions"],
  [{ name: "discussion", owner: "acme", repo: "app", number: 5 }, "Discussions"],
  [{ name: "calendar" }, "Calendar feed"],
];

describe("Layout navigation", () => {
  it.each(CASES)("marks exactly one item as the current page on %j", (route, expected) => {
    render(
      <Layout route={route} login="octocat" onSignOut={() => {}} mainRef={createRef()}>
        <p>page</p>
      </Layout>,
    );
    const nav = screen.getAllByRole("navigation")[0]!;
    const current = [...nav.querySelectorAll('[aria-current="page"]')].map((a) => a.textContent);
    expect(current).toEqual([expected]);
  });
});
