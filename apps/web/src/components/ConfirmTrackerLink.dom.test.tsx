// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import { ApiError } from "../api/client";
import { expectNoAxeViolations } from "../test-dom";
import { ConfirmTrackerLink } from "./ConfirmTrackerLink";

// The component reads and changes the tracker account through the api index, so the index is replaced with stubs.
vi.mock("../api", () => ({ trackerPending: vi.fn(), confirmTrackerLink: vi.fn(), cancelTrackerLink: vi.fn() }));

const PENDING = { provider: "jira", displayName: "Ada", kind: "identity" } as const;
const QUESTION = "You signed in to Jira as Ada. Link that account to your GitHub account (octo)?";
const LINK_BUTTON = "Link my Jira account";
const EXPIRED = "That tracker link expired. Create the ticket again to get a new one.";
const CONFLICT = "That tracker account is already linked to another GitHub account.";
const UNAVAILABLE = "Could not check the tracker link. Try again.";

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

function renderNotice() {
  return render(<ConfirmTrackerLink login="octo" />);
}

describe("ConfirmTrackerLink", () => {
  it("asks about the tracker sign-in in an alert, with the link and cancel buttons", async () => {
    vi.mocked(api.trackerPending).mockResolvedValue(PENDING);
    const { container } = renderNotice();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(QUESTION);
    screen.getByRole("button", { name: LINK_BUTTON });
    screen.getByRole("button", { name: "Cancel" });
    await expectNoAxeViolations(container);
  });

  it("announces a linked account politely and moves focus to the outcome", async () => {
    vi.mocked(api.trackerPending).mockResolvedValue(PENDING);
    vi.mocked(api.confirmTrackerLink).mockResolvedValue({ linked: true, provider: "jira", requeued: 0 });
    const { container } = renderNotice();
    fireEvent.click(await screen.findByRole("button", { name: LINK_BUTTON }));
    const outcome = await screen.findByRole("status");
    expect(outcome.textContent).toBe("Account linked.");
    expect(outcome.getAttribute("aria-live")).toBe("polite");
    await waitFor(() => expect(document.activeElement).toBe(outcome));
    await expectNoAxeViolations(container);
  });

  it("treats a 404 on link as an expired link", async () => {
    vi.mocked(api.trackerPending).mockResolvedValue(PENDING);
    vi.mocked(api.confirmTrackerLink).mockRejectedValue(new ApiError(404, "gone"));
    const { container } = renderNotice();
    fireEvent.click(await screen.findByRole("button", { name: LINK_BUTTON }));
    const outcome = await screen.findByRole("status");
    expect(outcome.textContent).toBe(EXPIRED);
    await waitFor(() => expect(document.activeElement).toBe(outcome));
    await expectNoAxeViolations(container);
  });

  it("keeps the alert and explains a 409 when another GitHub account holds the tracker account", async () => {
    vi.mocked(api.trackerPending).mockResolvedValue(PENDING);
    vi.mocked(api.confirmTrackerLink).mockRejectedValue(new ApiError(409, "taken"));
    const { container } = renderNotice();
    fireEvent.click(await screen.findByRole("button", { name: LINK_BUTTON }));
    const message = await screen.findByText(CONFLICT);
    expect(screen.getByRole("alert").contains(message)).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(message));
    await expectNoAxeViolations(container);
  });

  it("offers Try again when the check cannot run, then shows the account when a retry finds it", async () => {
    vi.mocked(api.trackerPending).mockRejectedValueOnce(new ApiError(500, "boom")).mockResolvedValueOnce(PENDING);
    const { container } = renderNotice();
    await screen.findByText(UNAVAILABLE);
    await expectNoAxeViolations(container);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(QUESTION);
    await waitFor(() => expect(document.activeElement).toBe(alert));
    await expectNoAxeViolations(container);
  });

  it("cancels the link and says nothing was linked", async () => {
    vi.mocked(api.trackerPending).mockResolvedValue(PENDING);
    vi.mocked(api.cancelTrackerLink).mockResolvedValue(undefined);
    const { container } = renderNotice();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    const outcome = await screen.findByRole("status");
    expect(outcome.textContent).toBe("Nothing was linked.");
    expect(api.cancelTrackerLink).toHaveBeenCalledTimes(1);
    await expectNoAxeViolations(container);
  });
});
