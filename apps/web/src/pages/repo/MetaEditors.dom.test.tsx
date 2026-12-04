// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations } from "../../test-dom";
import { LabelsEditor, MilestoneEditor, type MetaEditorProps } from "./MetaEditors";

afterEach(cleanup);

const bug = { id: "L1", name: "bug", color: "d73a4a", description: null };
const docs = { id: "L2", name: "docs", color: "0075ca", description: null };
const m1 = { id: "M1", number: 1, title: "v1.0", state: "OPEN" as const, dueOn: null, description: null, openIssues: 0, closedIssues: 0 };

function props(over: Partial<MetaEditorProps> = {}): MetaEditorProps {
  return {
    visibility: "PUBLIC",
    repository: "o/r",
    current: { labels: [bug], milestone: null },
    labels: [bug, docs],
    milestones: [m1],
    metaError: null,
    save: vi.fn(async () => {}),
    refresh: vi.fn(),
    ...over,
  };
}

describe("LabelsEditor (D46, shared by issues and pull requests)", () => {
  it("saves the replacement set with visibilityConfirm on a public repository, after showing the warning", async () => {
    const p = props();
    const { container } = render(<LabelsEditor {...p} />);
    const save = screen.getByRole("button", { name: "Save labels" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "docs" }));
    expect(screen.getByRole("note").textContent).toContain("o/r is public");
    fireEvent.click(save);
    await waitFor(() => expect(p.save).toHaveBeenCalledWith({ labelIds: ["L1", "L2"], visibilityConfirm: "PUBLIC" }));
    expect(p.refresh).toHaveBeenCalledWith("Labels saved");
    await expectNoAxeViolations(container);
  });

  it("shows GitHub's refusal as an alert", async () => {
    const p = props({ visibility: "PRIVATE", save: vi.fn(async () => Promise.reject(new Error("Resource not accessible"))) });
    render(<LabelsEditor {...p} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "bug" }));
    fireEvent.click(screen.getByRole("button", { name: "Save labels" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Resource not accessible");
    expect(p.save).toHaveBeenCalledWith({ labelIds: [] });
  });
});

describe("MilestoneEditor", () => {
  it("sets and clears the milestone", async () => {
    const p = props({ visibility: "PRIVATE" });
    const { rerender } = render(<MilestoneEditor {...p} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Milestone" }), { target: { value: "M1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save milestone" }));
    await waitFor(() => expect(p.save).toHaveBeenCalledWith({ milestoneId: "M1" }));

    const withMilestone = props({ visibility: "PRIVATE", current: { labels: [], milestone: { number: 1, title: "v1.0" } } });
    rerender(<MilestoneEditor {...withMilestone} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Milestone" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save milestone" }));
    await waitFor(() => expect(withMilestone.save).toHaveBeenCalledWith({ milestoneId: null }));
    expect(withMilestone.refresh).toHaveBeenCalledWith("Milestone removed");
  });
});
