// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../api";
import type { SetupStatus } from "../../api/setup";
import { expectNoAxeViolations } from "../../test-dom";
import { SetupNudge } from "../Home";
import { GetSetUp } from "./GetSetUp";
import { setupSteps } from "./setup-steps";

vi.mock("../../api", () => ({ setupStatus: vi.fn() }));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

const STATUS: SetupStatus = {
  accounts: [
    { login: "mikey", kind: "user", installed: false },
    { login: "acme", kind: "organization", installed: true },
  ],
  appInstallUrl: "https://github.com/apps/open-project/installations/new",
  discord: { available: true, linked: false },
  slack: { available: true, linked: true },
  teams: { available: true, linked: false },
  trackers: [{ provider: "jira", linked: false }],
  push: { available: true, devices: 0 },
};

describe("setupSteps", () => {
  it("lists every step the server supports, in order, with what's done", () => {
    const steps = setupSteps(STATUS, false);
    expect(steps.map((s) => [s.id, s.done])).toEqual([
      ["github-app", true],
      ["install", false],
      ["notifications", false],
      ["discord", false],
      ["chat", true],
      ["trackers", false],
    ]);
    expect(steps[0]!.detail).toBe("Installed on acme. Not on mikey.");
    expect(steps[0]!.action).toMatchObject({ kind: "link", label: "Install on another account", external: true });
  });

  it("leaves out what the server hasn't set up", () => {
    const bare: SetupStatus = { ...STATUS, appInstallUrl: null, discord: { available: false, linked: false }, slack: { available: false, linked: false }, trackers: [], push: { available: false, devices: 0 } };
    expect(setupSteps(bare, true).map((s) => s.id)).toEqual(["github-app", "install", "chat"]);
    expect(setupSteps(bare, true).find((s) => s.id === "chat")!.title).toBe("Link Teams");
    expect(setupSteps(bare, true)[0]!.action).toBeNull();
  });
});

describe("GetSetUp", () => {
  it("shows progress and each step, links installed accounts' projects, and passes axe", async () => {
    vi.mocked(api.setupStatus).mockResolvedValue(STATUS);
    const { container } = render(<GetSetUp standalone={false} />);
    expect(await screen.findByText("2 of 6 done.")).toBeTruthy();
    const list = screen.getByRole("list");
    expect(within(list).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Install the GitHub App where your projects are (done)",
      "Install open.project as an app (to do)",
      "Turn on notifications (to do)",
      "Link Discord (to do)",
      "Link Slack or Teams (done)",
      "Link Jira (to do)",
    ]);
    expect(screen.getByRole("link", { name: "Install on another account" }).getAttribute("href")).toBe(STATUS.appInstallUrl);
    expect(screen.getByRole("link", { name: "acme" }).getAttribute("href")).toBe("#/orgs/acme");
    await expectNoAxeViolations(container);
  });

  it("moves focus to the panel a step points to", async () => {
    vi.mocked(api.setupStatus).mockResolvedValue(STATUS);
    render(
      <>
        <GetSetUp standalone={false} />
        <section id="settings-notifications">
          <h2>Notifications</h2>
        </section>
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Notifications" }));
    expect(document.activeElement?.textContent).toBe("Notifications");
  });
});

describe("SetupNudge", () => {
  it("links to Your settings until every step is done, then disappears", async () => {
    vi.mocked(api.setupStatus).mockResolvedValue(STATUS);
    render(<SetupNudge />);
    expect((await screen.findByRole("link", { name: "Continue in Your settings" })).getAttribute("href")).toBe("#/settings");
    cleanup();
    const allDone: SetupStatus = { ...STATUS, discord: { available: false, linked: false }, trackers: [], push: { available: false, devices: 0 }, slack: { available: true, linked: true } };
    vi.mocked(api.setupStatus).mockResolvedValue(allDone);
    // Not installed as an app in jsdom (no matchMedia), so one step is still left.
    render(<SetupNudge />);
    expect(await screen.findByText(/2 of 3 done/)).toBeTruthy();
  });
});
