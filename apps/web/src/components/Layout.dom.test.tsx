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

describe("Layout navigation memory", () => {
  const hrefs = () => Object.fromEntries([...screen.getAllByRole("navigation")[0]!.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]));
  const recent = { owner: "acme", repo: { owner: "acme", repo: "app" }, project: { owner: "acme", number: 3 }, places: [] };

  it("sends every item home when nothing was visited yet", () => {
    render(
      <Layout route={{ name: "home" }} login="octocat" onSignOut={() => {}} mainRef={createRef()}>
        <p>page</p>
      </Layout>,
    );
    expect(hrefs()).toMatchObject({ Projects: "#/", Repos: "#/", "Pull requests": "#/", Planning: "#/" });
  });

  it("goes back to the last repository and board from a page that has none of its own", () => {
    render(
      <Layout route={{ name: "settings" }} login="octocat" recent={recent} onSignOut={() => {}} mainRef={createRef()}>
        <p>page</p>
      </Layout>,
    );
    expect(hrefs()).toMatchObject({
      Projects: "#/orgs/acme",
      Repos: "#/repos/acme/app/overview",
      "Pull requests": "#/repos/acme/app/pulls",
      Discussions: "#/repos/acme/app/discussions",
      Planning: "#/projects/acme/3/sprint",
    });
  });

  it("keeps to the page's own owner: another owner's remembered repository is not offered", () => {
    render(
      <Layout route={{ name: "owner", owner: "other" }} login="octocat" recent={recent} onSignOut={() => {}} mainRef={createRef()}>
        <p>page</p>
      </Layout>,
    );
    expect(hrefs()).toMatchObject({ Projects: "#/orgs/other", Repos: "#/orgs/other", "Pull requests": "#/orgs/other", Planning: "#/orgs/other" });
  });

  it("fills in the same owner's last board on a repository page", () => {
    render(
      <Layout route={{ name: "repo", owner: "acme", repo: "docs", tab: "issues" }} login="octocat" recent={recent} onSignOut={() => {}} mainRef={createRef()}>
        <p>page</p>
      </Layout>,
    );
    expect(hrefs()).toMatchObject({ Repos: "#/repos/acme/docs/overview", Planning: "#/projects/acme/3/sprint" });
  });
});
