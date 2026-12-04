// @vitest-environment jsdom
import type { FieldForEdit, Project } from "@open-project/core";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fieldForEdit, updateFieldIterations, updateFieldOptions } from "../../api";
import { ApiError } from "../../api/client";
import { expectNoAxeViolations, shimDialogMethods } from "../../test-dom";
import { FieldListEditor } from "./FieldListEditor";
import type { ProjectOps } from "./ops";

vi.mock("../../api", () => ({ fieldForEdit: vi.fn(), updateFieldOptions: vi.fn(), updateFieldIterations: vi.fn() }));
shimDialogMethods();
afterEach(cleanup);
beforeEach(() => vi.resetAllMocks());

const project = { id: "P1", status: null } as unknown as Project;
const PRIORITY: FieldForEdit = {
  id: "F1",
  name: "Priority",
  dataType: "SINGLE_SELECT",
  projectId: "P1",
  options: [
    { id: "o1", name: "High", color: "RED", description: "" },
    { id: "o2", name: "Low", color: "GRAY", description: "" },
  ],
};
const SPRINT: FieldForEdit = {
  id: "F2",
  name: "Sprint",
  dataType: "ITERATION",
  projectId: "P1",
  defaultDuration: 14,
  iterations: [{ id: "i1", title: "Sprint 1", startDate: "2026-11-16", duration: 14, completed: false }],
};

/** ops.run as the project page runs it: the write, then null or the error's message. */
function ops(): ProjectOps {
  return {
    run: vi.fn(async (_done: string, write: () => Promise<unknown>) => {
      try {
        await write();
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    }),
    openItem: vi.fn(),
  } as unknown as ProjectOps;
}

describe("FieldListEditor (D21)", () => {
  it("asks before removing an option, then sends the list with the removal named", async () => {
    vi.mocked(fieldForEdit).mockResolvedValue(PRIORITY);
    vi.mocked(updateFieldOptions).mockResolvedValue({ removed: ["o2"] });
    const onClose = vi.fn();
    const { container } = render(<FieldListEditor field={{ id: "F1", name: "Priority", dataType: "SINGLE_SELECT" }} project={project} ops={ops()} kind="options" onClose={onClose} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove Low" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/cleared on every item/)).toBeTruthy();
    expect(updateFieldOptions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove and save" }));
    await waitFor(() =>
      expect(updateFieldOptions).toHaveBeenCalledWith("P1", "F1", {
        options: [{ id: "o1", name: "High", color: "RED", description: "" }],
        expectedOptionIds: ["o1", "o2"],
        removeOptionIds: ["o2"],
      }),
    );
    expect(onClose).toHaveBeenCalled();
    await expectNoAxeViolations(container);
  });

  it("offers to load the field again after a 409", async () => {
    vi.mocked(fieldForEdit).mockResolvedValue(PRIORITY);
    vi.mocked(updateFieldOptions).mockRejectedValue(new ApiError(409, "This field changed on GitHub since you opened it."));
    render(<FieldListEditor field={{ id: "F1", name: "Priority", dataType: "SINGLE_SELECT" }} project={project} ops={ops()} kind="options" onClose={vi.fn()} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Option 1 name" }), { target: { value: "Urgent" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Load the field again" }));
    await waitFor(() => expect(fieldForEdit).toHaveBeenCalledTimes(2));
  });
});

describe("FieldListEditor (D47)", () => {
  it("adds the next iteration after the last one, without asking when nothing is removed", async () => {
    vi.mocked(fieldForEdit).mockResolvedValue(SPRINT);
    vi.mocked(updateFieldIterations).mockResolvedValue({ removed: [] });
    render(<FieldListEditor field={{ id: "F2", name: "Sprint", dataType: "ITERATION" }} project={project} ops={ops()} kind="iterations" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add next iteration" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateFieldIterations).toHaveBeenCalledWith("P1", "F2", {
        iterations: [
          { id: "i1", title: "Sprint 1", startDate: "2026-11-16", duration: 14 },
          { title: "Iteration 2", startDate: "2026-11-30", duration: 14 },
        ],
        expectedIterationIds: ["i1"],
        removeIterationIds: [],
      }),
    );
  });
});
