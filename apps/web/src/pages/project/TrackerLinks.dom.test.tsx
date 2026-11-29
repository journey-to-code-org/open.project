// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectTrackerLinks, type TrackerLinkView } from "../../api/tracker";
import { expectNoAxeViolations, shimDialogMethods } from "../../test-dom";
import { TrackerLinks } from "./TrackerLinks";

// The project's links come from the tracker api module, which is replaced with stubs so no request is sent.
vi.mock("../../api/tracker", () => ({ projectTrackerLinks: vi.fn(), deleteTrackerLink: vi.fn() }));
shimDialogMethods();

const LINKS: TrackerLinkView[] = [
  {
    id: "l1",
    provider: "jira",
    externalKey: "ABC-12",
    externalUrl: "https://example.atlassian.net/browse/ABC-12",
    githubKind: "issue",
    repository: "acme/app",
    syncStatus: true,
    createdAt: 0,
    canRemove: true,
  },
  {
    id: "l2",
    provider: "linear",
    externalKey: "LIN-7",
    externalUrl: "https://linear.app/acme/issue/LIN-7",
    githubKind: "draft",
    repository: null,
    syncStatus: false,
    createdAt: 0,
    canRemove: false,
  },
];

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe("TrackerLinks", () => {
  it("says no tickets are linked when the project has none", async () => {
    vi.mocked(projectTrackerLinks).mockResolvedValue({ links: [] });
    const { container } = render(<TrackerLinks owner="acme" number={3} />);
    await screen.findByText(/No tracker tickets are linked to this project yet/);
    await expectNoAxeViolations(container);
  });

  it("links each key in a new tab, and offers Remove only on a ticket the caller created", async () => {
    vi.mocked(projectTrackerLinks).mockResolvedValue({ links: LINKS });
    const { container } = render(<TrackerLinks owner="acme" number={3} />);
    await screen.findByRole("table", { name: "Tickets linked to this project" });
    // jsdom joins the screen-reader-only span without its leading space, so the name allows either spacing.
    const key = screen.getByRole("link", { name: /^ABC-12\s*\(opens in a new tab\)$/ });
    expect(key.getAttribute("href")).toBe("https://example.atlassian.net/browse/ABC-12");
    expect(key.getAttribute("target")).toBe("_blank");
    expect(key.getAttribute("rel")).toBe("noopener noreferrer");
    screen.getByRole("link", { name: /^LIN-7\s*\(opens in a new tab\)$/ });
    screen.getByRole("button", { name: "Remove link to ABC-12" });
    expect(screen.queryByRole("button", { name: "Remove link to LIN-7" })).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("opens the confirm dialog on Remove, naming the ticket, with no axe violations", async () => {
    vi.mocked(projectTrackerLinks).mockResolvedValue({ links: LINKS });
    const { container } = render(<TrackerLinks owner="acme" number={3} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove link to ABC-12" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove this link?" });
    expect(dialog.textContent).toContain("Remove the link to ABC-12?");
    await expectNoAxeViolations(container);
  });
});
