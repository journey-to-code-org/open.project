// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCalendarFeed, listCalendarFeeds, revokeCalendarFeed, updateCalendarFeed, type CalendarFeedView } from "../../api/calendar";
import { ApiError } from "../../api/client";
import { expectNoAxeViolations } from "../../test-dom";
import { CalendarPage } from "./CalendarPage";

// The api module is replaced with stubs so no request is sent. The real module is kept for everything it exports.
vi.mock("../../api/calendar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/calendar")>()),
  listCalendarFeeds: vi.fn(),
  createCalendarFeed: vi.fn(),
  updateCalendarFeed: vi.fn(),
  revokeCalendarFeed: vi.fn(),
}));

const URL = "https://app.example.test/calendar/TOKEN-VALUE.ics";
const WORK: CalendarFeedView = {
  id: "CF_1",
  label: "Work",
  repos: ["acme/app", "acme/api"],
  boards: ["acme/3"],
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:00.000Z",
};
const HOME: CalendarFeedView = {
  id: "CF_2",
  label: "Home",
  repos: ["acme/web"],
  boards: [],
  createdAt: "2026-11-02T10:00:00.000Z",
  updatedAt: "2026-11-02T10:00:00.000Z",
};
const PHONE: CalendarFeedView = { id: "CF_3", label: "Phone", repos: ["acme/app"], boards: [], createdAt: WORK.createdAt, updatedAt: WORK.updatedAt };

beforeEach(() => {
  vi.mocked(listCalendarFeeds).mockResolvedValue({ feeds: [WORK, HOME] });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.resetAllMocks();
});

/** The list row of a feed, found by its heading. */
async function rowFor(label: string): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { name: label });
  const row = heading.closest("li");
  if (!row) throw new Error(`no row for ${label}`);
  return row;
}

function fillCreate(label: string, repos: string, boards = "") {
  fireEvent.change(screen.getByLabelText("Label (required)"), { target: { value: label } });
  fireEvent.change(screen.getByLabelText("Repositories"), { target: { value: repos } });
  fireEvent.change(screen.getByLabelText("Boards"), { target: { value: boards } });
}

function submitCreate() {
  fireEvent.click(screen.getByRole("button", { name: "Create feed" }));
}

describe("CalendarPage", () => {
  it("create shows the link once, in a focused status, and clears the form", async () => {
    vi.mocked(createCalendarFeed).mockResolvedValue({ feed: PHONE, url: URL });
    render(<CalendarPage />);
    await rowFor("Work");
    // The page reads the list again after a create, so the server's list is what it shows.
    vi.mocked(listCalendarFeeds).mockResolvedValueOnce({ feeds: [WORK, HOME, PHONE] });
    fillCreate("Phone", "acme/app\n");
    submitCreate();

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Calendar feed created.");
    expect(screen.getByText("Save this link now. It is shown once.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(status));
    const field = screen.getByDisplayValue(URL) as HTMLInputElement;
    expect(field.readOnly).toBe(true);
    expect(createCalendarFeed).toHaveBeenCalledWith({ label: "Phone", repos: ["acme/app"], boards: [] });
    expect((screen.getByLabelText("Label (required)") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Repositories") as HTMLTextAreaElement).value).toBe("");
    // The new feed joins the list. Its address is not in the list.
    await rowFor("Phone");
    expect(screen.getAllByDisplayValue(URL)).toHaveLength(1);
  });

  it("Copy writes the link to the clipboard and says so", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    vi.mocked(createCalendarFeed).mockResolvedValue({ feed: PHONE, url: URL });
    render(<CalendarPage />);
    await rowFor("Work");
    fillCreate("Phone", "acme/app");
    submitCreate();
    await screen.findByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Link copied.");
    expect(writeText).toHaveBeenCalledWith(URL);
  });

  it("without a clipboard, Copy selects the link so it can be copied by hand", async () => {
    vi.mocked(createCalendarFeed).mockResolvedValue({ feed: PHONE, url: URL });
    render(<CalendarPage />);
    await rowFor("Work");
    fillCreate("Phone", "acme/app");
    submitCreate();
    await screen.findByRole("status");
    // The status region takes focus after it mounts. Wait for that first, so Copy's focus is not overwritten by it.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("status")));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText("Select the link and copy it.");
    expect(document.activeElement).toBe(screen.getByDisplayValue(URL));
  });

  it("lists each feed with its sources and created date, using the plural forms", async () => {
    render(<CalendarPage />);
    const work = await rowFor("Work");
    expect(within(work).getByText(/^2 repositories, 1 board/)).toBeTruthy();
    expect(within(work).getByRole("button", { name: /^Edit/ })).toBeTruthy();
    expect(within(work).getByRole("button", { name: /^Revoke/ })).toBeTruthy();
    const home = await rowFor("Home");
    expect(within(home).getByText(/^1 repository/)).toBeTruthy();
    expect(within(home).queryByText(/board/)).toBeNull();
  });

  it("says so when there are no feeds yet", async () => {
    vi.mocked(listCalendarFeeds).mockResolvedValue({ feeds: [] });
    render(<CalendarPage />);
    await screen.findByText("No calendar feeds yet.");
  });

  it("client checks show their messages in role=alert, focus it, and send nothing", async () => {
    render(<CalendarPage />);
    await rowFor("Work");
    submitCreate();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Enter a label");
    expect(alert.textContent).toContain("Add at least one repository or board");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(createCalendarFeed).not.toHaveBeenCalled();
  });

  it("a malformed repository line is refused before the request, with the server's wording", async () => {
    render(<CalendarPage />);
    await rowFor("Work");
    fillCreate("Phone", "acme");
    submitCreate();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Repository references look like owner/name");
    expect(createCalendarFeed).not.toHaveBeenCalled();
  });

  it("refuses a new feed at the limit of ten, before the request", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ ...WORK, id: `CF_${i}`, label: `Feed ${i}` }));
    vi.mocked(listCalendarFeeds).mockResolvedValue({ feeds: ten });
    render(<CalendarPage />);
    await rowFor("Feed 0");
    fillCreate("Phone", "acme/app");
    submitCreate();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("You can have at most 10 calendar feeds");
    expect(createCalendarFeed).not.toHaveBeenCalled();
  });

  it("a 400 from the server shows its message in role=alert, and keeps the form", async () => {
    vi.mocked(createCalendarFeed).mockRejectedValue(
      new ApiError(400, "Repository references look like owner/name", { error: "Repository references look like owner/name" }),
    );
    render(<CalendarPage />);
    await rowFor("Work");
    fillCreate("Phone", "acme/app");
    submitCreate();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Repository references look like owner/name");
    expect(createCalendarFeed).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText("Label (required)") as HTMLInputElement).value).toBe("Phone");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Edit then Save sends the new values and updates the row", async () => {
    const renamed: CalendarFeedView = { ...WORK, label: "Office", boards: ["acme/3", "acme/9"] };
    vi.mocked(updateCalendarFeed).mockResolvedValue({ feed: renamed });
    render(<CalendarPage />);
    const before = await rowFor("Work");
    fireEvent.click(within(before).getByRole("button", { name: /^Edit/ }));

    const label = within(before).getByLabelText("Label (required)") as HTMLInputElement;
    expect(label.value).toBe("Work");
    expect((within(before).getByLabelText("Repositories") as HTMLTextAreaElement).value).toBe("acme/app\nacme/api");
    expect((within(before).getByLabelText("Boards") as HTMLTextAreaElement).value).toBe("acme/3");
    fireEvent.change(label, { target: { value: "Office" } });
    fireEvent.change(within(before).getByLabelText("Boards"), { target: { value: "acme/3\nacme/9" } });
    fireEvent.click(within(before).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(updateCalendarFeed).toHaveBeenCalledWith("CF_1", { label: "Office", repos: ["acme/app", "acme/api"], boards: ["acme/3", "acme/9"] }),
    );
    const after = await rowFor("Office");
    expect(within(after).getByText(/^2 repositories, 2 boards/)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(after).getByRole("button", { name: /^Edit/ })));
  });

  it("Cancel in the editor closes it without sending anything", async () => {
    render(<CalendarPage />);
    const row = await rowFor("Work");
    fireEvent.click(within(row).getByRole("button", { name: /^Edit/ }));
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    await rowFor("Work");
    expect(updateCalendarFeed).not.toHaveBeenCalled();
  });

  it("Revoke then Confirm revoke calls revoke and removes the row, focusing the list heading", async () => {
    vi.mocked(revokeCalendarFeed).mockResolvedValue(undefined);
    render(<CalendarPage />);
    const row = await rowFor("Home");
    fireEvent.click(within(row).getByRole("button", { name: /^Revoke/ }));
    fireEvent.click(within(row).getByRole("button", { name: /^Confirm revoke/ }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Home" })).toBeNull());
    expect(revokeCalendarFeed).toHaveBeenCalledWith("CF_2");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Your feeds" }));
  });

  it("Cancel in the revoke step sends nothing and returns focus to Revoke", async () => {
    render(<CalendarPage />);
    const row = await rowFor("Home");
    fireEvent.click(within(row).getByRole("button", { name: /^Revoke/ }));
    fireEvent.click(within(row).getByRole("button", { name: /^Cancel/ }));
    const back = within(await rowFor("Home")).getByRole("button", { name: /^Revoke/ });
    await waitFor(() => expect(document.activeElement).toBe(back));
    expect(revokeCalendarFeed).not.toHaveBeenCalled();
  });

  it("a failed revoke shows the server message in role=alert and keeps the row", async () => {
    vi.mocked(revokeCalendarFeed).mockRejectedValue(new ApiError(500, "The feed could not be revoked."));
    render(<CalendarPage />);
    const row = await rowFor("Home");
    fireEvent.click(within(row).getByRole("button", { name: /^Revoke/ }));
    fireEvent.click(within(row).getByRole("button", { name: /^Confirm revoke/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The feed could not be revoked.");
    await rowFor("Home");
  });

  it("a failed first load shows the error with Try again, and a successful retry shows the list", async () => {
    vi.mocked(listCalendarFeeds).mockRejectedValueOnce(new ApiError(500, "The feeds could not be loaded."));
    render(<CalendarPage />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The feeds could not be loaded.");
    expect(screen.queryByRole("list")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await rowFor("Work");
    await rowFor("Home");
    expect(listCalendarFeeds).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("a successful create clears an earlier list error and shows the list the server returns", async () => {
    vi.mocked(listCalendarFeeds).mockRejectedValueOnce(new ApiError(500, "The feeds could not be loaded."));
    vi.mocked(createCalendarFeed).mockResolvedValue({ feed: PHONE, url: URL });
    render(<CalendarPage />);
    await screen.findByRole("alert");
    vi.mocked(listCalendarFeeds).mockResolvedValueOnce({ feeds: [WORK, HOME, PHONE] });
    fillCreate("Phone", "acme/app");
    submitCreate();

    await rowFor("Phone");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("a create reads the list again, and shows the server's list rather than the old one with the new feed added", async () => {
    vi.mocked(createCalendarFeed).mockResolvedValue({ feed: PHONE, url: URL });
    render(<CalendarPage />);
    await rowFor("Work");
    // The server's answer puts Phone first and has no Home, so the page must show that list as it is.
    vi.mocked(listCalendarFeeds).mockResolvedValueOnce({ feeds: [PHONE, WORK] });
    fillCreate("Phone", "acme/app");
    submitCreate();

    await rowFor("Phone");
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Phone", "Work"]);
    expect(listCalendarFeeds).toHaveBeenCalledTimes(2);
  });

  it("a revoke that finds the feed already gone says so, and reads the list again so its row goes", async () => {
    vi.mocked(revokeCalendarFeed).mockRejectedValue(new ApiError(404, "Not found"));
    render(<CalendarPage />);
    const row = await rowFor("Home");
    vi.mocked(listCalendarFeeds).mockResolvedValueOnce({ feeds: [WORK] });
    fireEvent.click(within(row).getByRole("button", { name: /^Revoke/ }));
    fireEvent.click(within(row).getByRole("button", { name: /^Confirm revoke/ }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Home" })).toBeNull());
    expect(screen.getByRole("alert").textContent).toBe("That feed was already revoked.");
    expect(listCalendarFeeds).toHaveBeenCalledTimes(2);
    expect(revokeCalendarFeed).toHaveBeenCalledWith("CF_2");
  });

  it("an edit that finds the feed gone shows that it no longer exists, and reads the list again", async () => {
    vi.mocked(updateCalendarFeed).mockRejectedValue(new ApiError(404, "Not found"));
    render(<CalendarPage />);
    const row = await rowFor("Work");
    vi.mocked(listCalendarFeeds).mockResolvedValueOnce({ feeds: [HOME] });
    fireEvent.click(within(row).getByRole("button", { name: /^Edit/ }));
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Work" })).toBeNull());
    expect(screen.getByRole("alert").textContent).toBe("This feed no longer exists.");
    expect(listCalendarFeeds).toHaveBeenCalledTimes(2);
  });

  it("the created-link notice clears when its feed is revoked, and stays when another feed is revoked", async () => {
    vi.mocked(createCalendarFeed).mockResolvedValue({ feed: PHONE, url: URL });
    vi.mocked(revokeCalendarFeed).mockResolvedValue(undefined);
    render(<CalendarPage />);
    await rowFor("Work");
    vi.mocked(listCalendarFeeds).mockResolvedValueOnce({ feeds: [WORK, HOME, PHONE] });
    fillCreate("Phone", "acme/app");
    submitCreate();
    await screen.findByRole("status");
    await rowFor("Phone");

    fireEvent.click(within(await rowFor("Home")).getByRole("button", { name: /^Revoke/ }));
    fireEvent.click(within(await rowFor("Home")).getByRole("button", { name: /^Confirm revoke/ }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Home" })).toBeNull());
    expect(screen.getByRole("status").textContent).toContain("Calendar feed created.");

    fireEvent.click(within(await rowFor("Phone")).getByRole("button", { name: /^Revoke/ }));
    fireEvent.click(within(await rowFor("Phone")).getByRole("button", { name: /^Confirm revoke/ }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByDisplayValue(URL)).toBeNull();
    expect(revokeCalendarFeed).toHaveBeenLastCalledWith("CF_3");
  });

  it("Confirm revoke and Cancel name the feed, as Edit and Revoke do", async () => {
    render(<CalendarPage />);
    const row = await rowFor("Home");
    fireEvent.click(within(row).getByRole("button", { name: /^Revoke/ }));
    // The label is in a visually hidden span after the text, as on Edit and Revoke. jsdom joins the span's text without its
    // leading space, so the pattern allows any run of characters between the words.
    expect(within(row).getByRole("button", { name: /^Confirm revoke.*Home$/ })).toBeTruthy();
    expect(within(row).getByRole("button", { name: /^Cancel.*Home$/ })).toBeTruthy();
  });

  it("a repeated error is announced again: focus returns to it when the same message comes back", async () => {
    render(<CalendarPage />);
    await rowFor("Work");
    submitCreate();
    const first = await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(first));

    (screen.getByLabelText("Label (required)") as HTMLInputElement).focus();
    expect(document.activeElement).not.toBe(first);
    submitCreate();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("alert")));
    expect(screen.getByRole("alert").textContent).toContain("Enter a label");
  });

  it("an 80-emoji label is sent, and the label field has no maxlength to cut it short", async () => {
    vi.mocked(createCalendarFeed).mockResolvedValue({ feed: PHONE, url: URL });
    render(<CalendarPage />);
    await rowFor("Work");
    const label = "\u{1F600}".repeat(80);
    fillCreate(label, "acme/app");
    expect(screen.getByLabelText("Label (required)").hasAttribute("maxlength")).toBe(false);
    submitCreate();
    await waitFor(() => expect(createCalendarFeed).toHaveBeenCalledWith({ label, repos: ["acme/app"], boards: [] }));
  });

  it("has no axe violations with feeds in the list", async () => {
    const { container } = render(<CalendarPage />);
    await rowFor("Work");
    await expectNoAxeViolations(container);
  });

  it("has no axe violations on the empty page", async () => {
    vi.mocked(listCalendarFeeds).mockResolvedValue({ feeds: [] });
    const { container } = render(<CalendarPage />);
    await screen.findByText("No calendar feeds yet.");
    await expectNoAxeViolations(container);
  });
});
