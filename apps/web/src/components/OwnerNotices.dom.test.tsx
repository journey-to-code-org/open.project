// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissOwnerNotices, ownerNotices, type OwnerNoticeView } from "../api/me";
import { expectNoAxeViolations } from "../test-dom";
import { OwnerNotices } from "./OwnerNotices";

// The notices come from the api/me module, which is replaced with stubs so no request is sent.
vi.mock("../api/me", () => ({ ownerNotices: vi.fn(), dismissOwnerNotices: vi.fn() }));

afterEach(cleanup);
beforeEach(() => vi.resetAllMocks());

const NOTICES: OwnerNoticeView[] = [
  { id: 4, kind: "chat-titles-off", createdAt: 0, project: { owner: "acme", number: 3 } },
  { id: 9, kind: "discord-unmapped", createdAt: 0, project: null },
];
const CHAT_TEXT =
  "A Slack or Teams channel you linked to acme's project #3 no longer shows titles, because you can no longer read that project. Titles return when you can.";
const DISCORD_TEXT =
  "A Discord channel you linked to a project you linked was removed from it after Discord refused messages three times in a row. Link the channel again with /project use if you still want updates.";

describe("OwnerNotices", () => {
  it("shows one banner per notice, with the text for its kind and project", async () => {
    vi.mocked(ownerNotices).mockResolvedValue({ notices: NOTICES });
    const { container } = render(<OwnerNotices />);
    expect(await screen.findByText(CHAT_TEXT)).toBeTruthy();
    expect(screen.getByText(DISCORD_TEXT)).toBeTruthy();
    expect(screen.getAllByRole("status")).toHaveLength(2);
    await expectNoAxeViolations(container);
  });

  it("Dismiss all sends the shown ids, clears the list, and leaves a focused status line", async () => {
    vi.mocked(ownerNotices).mockResolvedValue({ notices: NOTICES });
    vi.mocked(dismissOwnerNotices).mockResolvedValue(undefined);
    const { container } = render(<OwnerNotices />);
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss all" }));
    const done = await screen.findByText("Notices dismissed.");
    expect(dismissOwnerNotices).toHaveBeenCalledWith([4, 9]);
    expect(screen.queryByText(CHAT_TEXT)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(done));
    await expectNoAxeViolations(container);
  });

  it("shows an alert and keeps the notices when dismissing fails", async () => {
    vi.mocked(ownerNotices).mockResolvedValue({ notices: NOTICES });
    vi.mocked(dismissOwnerNotices).mockRejectedValue(new Error("offline"));
    const { container } = render(<OwnerNotices />);
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss all" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Those notices could not be dismissed. Try again.");
    expect(screen.getByText(CHAT_TEXT)).toBeTruthy();
    await expectNoAxeViolations(container);
  });

  it("shows nothing when the notices cannot be loaded", async () => {
    vi.mocked(ownerNotices).mockRejectedValue(new Error("offline"));
    const { container } = render(<OwnerNotices />);
    await waitFor(() => expect(ownerNotices).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(container.innerHTML).toBe("");
  });
});
