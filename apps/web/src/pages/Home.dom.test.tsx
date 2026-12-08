// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import type { SetupStatus } from "../api/setup";
import { recordVisit } from "../recent";
import { parseRoute } from "../router";
import { expectNoAxeViolations } from "../test-dom";
import { Home } from "./Home";

vi.mock("../api", () => ({ setupStatus: vi.fn(), listProjects: vi.fn(), listRepos: vi.fn() }));
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});
afterEach(cleanup);

const STATUS: SetupStatus = {
  accounts: [
    { login: "mikey", kind: "user", installed: true },
    { login: "acme", kind: "organization", installed: false },
  ],
  appInstallUrl: null,
  discord: { available: false, linked: false },
  slack: { available: false, linked: false },
  teams: { available: false, linked: false },
  trackers: [],
  push: { available: false, devices: 0 },
};

describe("home page", () => {
  it("lists the person's accounts as links, says where the App is missing, and folds the type-a-name forms away", async () => {
    vi.mocked(api.setupStatus).mockResolvedValue(STATUS);
    const { container } = render(<Home owner={null} />);
    const accounts = within(await screen.findByRole("region", { name: "Your accounts" }));
    expect(accounts.getByRole("link", { name: /mikey/ }).getAttribute("href")).toBe("#/orgs/mikey");
    expect(accounts.getByRole("link", { name: /acme.*App not installed/ }).getAttribute("href")).toBe("#/orgs/acme");
    expect(screen.getByText("Open another organization, user or repository").closest("details")?.open).toBe(false);
    expect(screen.queryByRole("region", { name: "Pick up where you left off" })).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("offers the places visited last, newest first", async () => {
    recordVisit(parseRoute("#/repos/acme/widgets/issues"));
    recordVisit(parseRoute("#/projects/acme/3/board"));
    vi.mocked(api.setupStatus).mockResolvedValue(STATUS);
    render(<Home owner={null} />);
    const links = within(await screen.findByRole("region", { name: "Pick up where you left off" })).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["#/projects/acme/3/board", "#/repos/acme/widgets/overview"]);
  });

  it("shows the forms open when the account list cannot be read and nothing was visited", async () => {
    vi.mocked(api.setupStatus).mockRejectedValue(new Error("down"));
    render(<Home owner={null} />);
    expect(await screen.findByLabelText("GitHub organization or user")).toBeTruthy();
    expect(screen.queryByText("Open another organization, user or repository")).toBeNull();
  });
});

describe("owner page", () => {
  it("lists projects and repositories, each one click away", async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ installed: true, projects: [{ id: "P1", number: 3, title: "Roadmap", url: "u", closed: true }] } as never);
    vi.mocked(api.listRepos).mockResolvedValue({ repos: [{ id: "R1", owner: "acme", name: "widgets", nameWithOwner: "acme/widgets", visibility: "PUBLIC", defaultBranch: "main", archived: true, viewerPermission: "ADMIN", hasDiscussionsEnabled: true, hasIssuesEnabled: true }] });
    const { container } = render(<Home owner="acme" />);
    expect((await screen.findByRole("link", { name: /Roadmap #3 Closed/ })).getAttribute("href")).toBe("#/projects/acme/3/board");
    expect((await screen.findByRole("link", { name: /widgets Public Archived/ })).getAttribute("href")).toBe("#/repos/acme/widgets/overview");
    await expectNoAxeViolations(container);
  });

  it("still shows the projects and the open-by-name form when repositories cannot be listed", async () => {
    vi.mocked(api.listProjects).mockResolvedValue({ installed: true, projects: [] } as never);
    vi.mocked(api.listRepos).mockRejectedValue(new Error("nope"));
    render(<Home owner="acme" />);
    expect(await screen.findByText(/acme has no projects yet/)).toBeTruthy();
    expect(screen.getByLabelText("Repository (owner/name)")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
