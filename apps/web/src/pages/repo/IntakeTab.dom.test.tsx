// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { IntakeCheckError, listIntake, submitIntake, type IntakeField, type IntakeList, type IntakeTemplateView } from "../../api/intake";
import type { RepoWithPolicy } from "../../api/repos";
import { expectNoAxeViolations } from "../../test-dom";
import { IntakeTab, resetIntakeSessions } from "./IntakeTab";

// The list and the submit come from the intake api module, which is replaced with stubs so no request is sent.
// The real module is kept for its error class.
vi.mock("../../api/intake", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/intake")>()),
  listIntake: vi.fn(),
  submitIntake: vi.fn(),
}));

function opt(label: string, required = false) {
  return { label, required };
}

function field(id: string, type: IntakeField["type"], over: Partial<IntakeField> = {}): IntakeField {
  return { id, type, label: id, description: "", placeholder: "", value: "", required: false, options: [], multiple: false, ...over };
}

const BUG: IntakeTemplateView = {
  slug: "bug",
  name: "Bug report",
  description: "Something is broken.",
  titlePrefix: "[Bug] ",
  fields: [
    field("intro", "markdown", { label: "", value: "Tell us what happened." }),
    field("summary", "input", { label: "Summary", description: "Short and specific.", required: true }),
    field("details", "textarea", { label: "Details", value: "Steps:" }),
    field("area", "dropdown", { label: "Area", required: true, options: [opt("Web"), opt("API")] }),
    field("checks", "checkboxes", { label: "Checks", options: [opt("I searched", true), opt("Logs attached")] }),
  ],
};

const FEATURE: IntakeTemplateView = {
  slug: "feature",
  name: "Feature request",
  description: "",
  titlePrefix: "",
  fields: [field("idea", "textarea", { label: "Idea", required: true })],
};

const LIST: IntakeList = {
  templates: [BUG, FEATURE],
  skipped: [{ slug: "broken", reason: "The form has no body." }],
};

const PRIVATE_REPO: RepoWithPolicy = {
  id: "R_1",
  owner: "acme",
  name: "app",
  nameWithOwner: "acme/app",
  visibility: "PRIVATE",
  defaultBranch: "main",
  archived: false,
  viewerPermission: "WRITE",
  hasDiscussionsEnabled: false,
  hasIssuesEnabled: true,
  denyWrites: [],
  releaseConfigured: false,
};
const PUBLIC_REPO: RepoWithPolicy = { ...PRIVATE_REPO, visibility: "PUBLIC" };

const CREATED = { number: 42, url: "https://github.com/acme/app/issues/42", skipped: { labels: [], projects: [] } };
/** Where a send of the Bug report form is kept until its outcome is known. */
const STORED = "open-project:intake:acme/app/bug";

beforeEach(() => {
  vi.mocked(listIntake).mockResolvedValue(LIST);
});
afterEach(() => {
  cleanup();
  resetIntakeSessions();
  sessionStorage.clear();
  vi.resetAllMocks();
});

async function openBugForm() {
  fireEvent.click(await screen.findByRole("button", { name: /^Start\s*Bug report$/ }));
}

/** Fills the title and every required field with valid answers. */
function fillValid() {
  fireEvent.change(screen.getByLabelText("Title (required)"), { target: { value: "Crash on save" } });
  fireEvent.change(screen.getByLabelText("Summary (required)"), { target: { value: "Save fails" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Area (required)" }), { target: { value: "Web" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "I searched (required)" }));
}

function submitForm() {
  fireEvent.click(screen.getByRole("button", { name: /^Create (public )?request$/ }));
}

describe("IntakeTab", () => {
  it("lists each request form with a Start button, notes the skipped ones, and has no axe violations", async () => {
    const { container } = render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await screen.findByRole("button", { name: /^Start\s*Bug report$/ });
    screen.getByRole("button", { name: /^Start\s*Feature request$/ });
    screen.getByText("Some request forms could not be used:");
    screen.getByText(/The form has no body\./);
    expect(listIntake).toHaveBeenCalledWith("acme", "app");
    await expectNoAxeViolations(container);
  });

  it("Start shows the form with each label bound to its control, and has no axe violations", async () => {
    const { container } = render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    screen.getByRole("heading", { name: "Bug report" });
    screen.getByText("Fields marked (required) must be filled in.");
    screen.getByText("Tell us what happened.");
    expect(screen.getByLabelText("Summary (required)").tagName).toBe("INPUT");
    expect(screen.getByLabelText("Details").tagName).toBe("TEXTAREA");
    screen.getByRole("combobox", { name: "Area (required)" });
    screen.getByRole("group", { name: "Checks" });
    screen.getByRole("checkbox", { name: "I searched (required)" });
    screen.getByRole("checkbox", { name: "Logs attached" });
    const hintId = screen.getByLabelText("Summary (required)").getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(hintId)?.textContent).toBe("Short and specific.");
    await expectNoAxeViolations(container);
  });

  it("blocks a submit with a blank required field, and sends nothing", async () => {
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fireEvent.change(screen.getByLabelText("Title (required)"), { target: { value: "Crash" } });
    submitForm();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Check the highlighted fields.");
    expect(within(alert).getAllByText("This field is required.")).toHaveLength(2);
    expect(submitIntake).not.toHaveBeenCalled();
  });

  it("a 400 lists each error, shows it under its field, and moves focus to the summary", async () => {
    vi.mocked(submitIntake).mockRejectedValue(new IntakeCheckError("Check the highlighted fields.", { summary: "Use a shorter summary." }));
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Check the highlighted fields.");
    within(alert).getByText("Use a shorter summary.");
    const describedBy = (screen.getByLabelText("Summary (required)").getAttribute("aria-describedby") ?? "").split(" ");
    expect(describedBy.some((id) => document.getElementById(id)?.textContent === "Use a shorter summary.")).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(submitIntake).toHaveBeenCalledWith("acme", "app", "bug", expect.objectContaining({ title: "Crash on save" }));
  });

  it("a 201 shows the status line with the issue link, and Submit another clears the answers", async () => {
    vi.mocked(submitIntake).mockResolvedValue({ ...CREATED, skipped: { labels: ["triage"], projects: [] } });
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await screen.findByText("Request created");
    const status = screen.getByRole("status");
    await waitFor(() => expect(document.activeElement).toBe(status));
    const link = screen.getByRole("link", { name: /View issue #42/ });
    expect(link.getAttribute("href")).toBe("https://github.com/acme/app/issues/42");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    screen.getByText(/so they were not added: triage\./);
    fireEvent.click(screen.getByRole("button", { name: "Submit another" }));
    expect((screen.getByLabelText("Title (required)") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Summary (required)") as HTMLInputElement).value).toBe("");
  });

  it("a 422 that is not a visibility gate shows its message, and offers no confirmation", async () => {
    const message = "Title is too long (maximum is 256 characters)";
    vi.mocked(submitIntake).mockRejectedValueOnce(new ApiError(422, message, { error: message }));
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(message);
    expect(screen.queryByRole("button", { name: "Confirm and create public request" })).toBeNull();
  });

  it("a 422 shows the visibility warning, and its confirm submits again with visibilityConfirm PUBLIC", async () => {
    vi.mocked(submitIntake)
      .mockRejectedValueOnce(new ApiError(422, "This repository is public.", { error: "This repository is public.", gate: "visibility" }))
      .mockResolvedValueOnce(CREATED);
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    const warning = await screen.findByRole("note");
    expect(warning.textContent).toContain("acme/app is public.");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and create public request" }));
    await screen.findByText("Request created");
    expect(vi.mocked(submitIntake).mock.calls[0]?.[3]).not.toHaveProperty("visibilityConfirm");
    expect(vi.mocked(submitIntake).mock.calls[1]?.[3]).toHaveProperty("visibilityConfirm", "PUBLIC");
  });

  it("on a public repository the warning shows before the submit, and the submit sends visibilityConfirm PUBLIC", async () => {
    vi.mocked(submitIntake).mockResolvedValue(CREATED);
    render(<IntakeTab owner="acme" repo="app" info={PUBLIC_REPO} />);
    await openBugForm();
    expect(screen.getByRole("note").textContent).toContain("acme/app is public.");
    fillValid();
    fireEvent.click(screen.getByRole("button", { name: "Create public request" }));
    await screen.findByText("Request created");
    expect(vi.mocked(submitIntake).mock.calls[0]?.[3]).toHaveProperty("visibilityConfirm", "PUBLIC");
  });

  it("Back returns focus to the Start button of the form it closed", async () => {
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    const start = await screen.findByRole("button", { name: /^Start\s*Bug report$/ });
    expect(document.activeElement).toBe(start);
  });

  it("a create still running when the person leaves is shown when they return, and is not sent twice", async () => {
    let finish: (created: typeof CREATED) => void = () => {};
    vi.mocked(submitIntake).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await waitFor(() => expect(submitIntake).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    expect((screen.getByRole("button", { name: /^Creating/ }) as HTMLButtonElement).disabled).toBe(true);
    finish(CREATED);
    await screen.findByText("Request created");
    expect(submitIntake).toHaveBeenCalledTimes(1);
  });

  it("a finished create is shown when they return, until Submit another clears it", async () => {
    vi.mocked(submitIntake).mockResolvedValueOnce(CREATED);
    const first = render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await screen.findByText("Request created");
    first.unmount();

    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    await screen.findByText("Request created");
    fireEvent.click(screen.getByRole("button", { name: "Submit another" }));
    expect((screen.getByLabelText("Summary (required)") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Start\s*Bug report$/ }));
    expect(screen.queryByText("Request created")).toBeNull();
  });

  it("a send that was never answered is restored when the form opens again, and the next submit sends its request id", async () => {
    sessionStorage.setItem(
      STORED,
      JSON.stringify({
        requestId: "req-restore-01",
        title: "Crash on save",
        answers: { summary: "Save fails", details: "Steps:", area: "Web", checks: ["I searched"] },
      }),
    );
    vi.mocked(submitIntake).mockResolvedValueOnce(CREATED);
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    expect((screen.getByLabelText("Title (required)") as HTMLInputElement).value).toBe("Crash on save");
    expect((screen.getByLabelText("Summary (required)") as HTMLInputElement).value).toBe("Save fails");
    expect((screen.getByRole("combobox", { name: "Area (required)" }) as HTMLSelectElement).value).toBe("Web");
    expect((screen.getByRole("checkbox", { name: "I searched (required)" }) as HTMLInputElement).checked).toBe(true);
    // The notice sits inside a status region that was already in the DOM when the notice was added, so screen readers announce it.
    const region = screen.getByText(/Your last send did not get an answer/).closest("[role='status']");
    expect(region).not.toBeNull();
    expect(region?.textContent).toContain("Check the repository's issues before you send it again.");
    submitForm();
    await screen.findByText("Request created");
    expect(submitIntake).toHaveBeenCalledWith(
      "acme",
      "app",
      "bug",
      expect.objectContaining({ requestId: "req-restore-01", title: "Crash on save" }),
    );
    expect(screen.queryByText(/Your last send did not get an answer/)).toBeNull();
  });

  it("Submit another removes the stored request, so a reload shows no notice, and the next request gets a new id", async () => {
    vi.mocked(submitIntake).mockResolvedValue(CREATED);
    const first = render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await screen.findByText("Request created");
    // A record left behind by some other path: Submit another must remove it too.
    sessionStorage.setItem(STORED, JSON.stringify({ requestId: "req-leftover-1", title: "Old", answers: {} }));
    fireEvent.click(screen.getByRole("button", { name: "Submit another" }));
    expect(sessionStorage.getItem(STORED)).toBeNull();
    first.unmount();

    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    expect(screen.queryByText(/Your last send did not get an answer/)).toBeNull();
    expect((screen.getByLabelText("Title (required)") as HTMLInputElement).value).toBe("");
    fillValid();
    submitForm();
    await screen.findByText("Request created");
    const ids = vi.mocked(submitIntake).mock.calls.map((call) => call[3].requestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("a network failure keeps the stored request, and the retry sends the same request id", async () => {
    vi.mocked(submitIntake).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(CREATED);
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await screen.findByText("Failed to fetch");
    const kept = JSON.parse(sessionStorage.getItem(STORED) ?? "null") as { requestId: string; title: string } | null;
    expect(kept).toMatchObject({ title: "Crash on save" });
    submitForm();
    await screen.findByText("Request created");
    const ids = vi.mocked(submitIntake).mock.calls.map((call) => call[3].requestId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(kept?.requestId).toBe(ids[0]);
    expect(sessionStorage.getItem(STORED)).toBeNull();
  });

  it("an edit after a network failure is kept, so the reopened form shows it, and the retry keeps the first request id", async () => {
    vi.mocked(submitIntake).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(CREATED);
    const first = render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await screen.findByText("Failed to fetch");
    fireEvent.change(screen.getByLabelText("Summary (required)"), { target: { value: "Save fails badly" } });
    fireEvent.change(screen.getByLabelText("Title (required)"), { target: { value: "Crash on save, twice" } });
    first.unmount();

    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    expect((screen.getByLabelText("Title (required)") as HTMLInputElement).value).toBe("Crash on save, twice");
    expect((screen.getByLabelText("Summary (required)") as HTMLInputElement).value).toBe("Save fails badly");
    submitForm();
    await screen.findByText("Request created");
    const sent = vi.mocked(submitIntake).mock.calls.map((call) => call[3]);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.requestId).toBe(sent[0]?.requestId);
    expect(sent[1]).toMatchObject({ title: "Crash on save, twice", answers: { summary: "Save fails badly" } });
  });

  it("a 409 shows the server's message and keeps the typed content, and the next submit is a new request with the same answers", async () => {
    const message = "This request id was already used for a different request.";
    vi.mocked(submitIntake)
      .mockRejectedValueOnce(new ApiError(409, message, { error: message }))
      .mockResolvedValueOnce(CREATED);
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(message);
    expect((screen.getByLabelText("Title (required)") as HTMLInputElement).value).toBe("Crash on save");
    expect((screen.getByLabelText("Summary (required)") as HTMLInputElement).value).toBe("Save fails");
    submitForm();
    await screen.findByText("Request created");
    const sent = vi.mocked(submitIntake).mock.calls.map((call) => call[3]);
    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    expect(second?.requestId).toEqual(expect.any(String));
    expect(second?.requestId).not.toBe(first?.requestId);
    expect({ ...second, requestId: undefined }).toEqual({ ...first, requestId: undefined });
  });

  it("a 400 removes the stored request", async () => {
    vi.mocked(submitIntake).mockRejectedValueOnce(new IntakeCheckError("Check the highlighted fields.", { summary: "Use a shorter summary." }));
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await screen.findByRole("alert");
    expect(sessionStorage.getItem(STORED)).toBeNull();
  });

  it("the visibility confirmation is sent with the same request id as the first submit", async () => {
    vi.mocked(submitIntake)
      .mockRejectedValueOnce(new ApiError(422, "This repository is public.", { error: "This repository is public.", gate: "visibility" }))
      .mockResolvedValueOnce(CREATED);
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fillValid();
    submitForm();
    await screen.findByRole("note");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and create public request" }));
    await screen.findByText("Request created");
    const ids = vi.mocked(submitIntake).mock.calls.map((call) => call[3].requestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBe(ids[0]);
  });

  it("a browser that refuses sessionStorage still sends the request", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Access is denied for this document.", "SecurityError");
    });
    try {
      vi.mocked(submitIntake).mockResolvedValue(CREATED);
      render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
      await openBugForm();
      fillValid();
      submitForm();
      await screen.findByText("Request created");
      expect(submitIntake).toHaveBeenCalledTimes(1);
    } finally {
      setItem.mockRestore();
      getItem.mockRestore();
    }
  });

  it("Back returns to the list of request forms", async () => {
    render(<IntakeTab owner="acme" repo="app" info={PRIVATE_REPO} />);
    await openBugForm();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("button", { name: /^Start\s*Bug report$/ });
    screen.getByRole("button", { name: /^Start\s*Feature request$/ });
  });
});
