// @vitest-environment jsdom
import type { Project } from "@open-project/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../api";
import { ApiError } from "../../api/client";
import { expectNoAxeViolations } from "../../test-dom";
import { ColumnLimits, limitChanges, limitFor, validLimit } from "./ColumnLimits";

vi.mock("../../api", () => ({ columnLimits: vi.fn(), setColumnLimit: vi.fn() }));
afterEach(cleanup);
beforeEach(() => vi.resetAllMocks());

const PROJECT: Project = {
  id: "PVT_1",
  number: 1,
  title: "Roadmap",
  url: "u",
  closed: false,
  public: false,
  owner: "acme",
  status: { id: "F_STATUS", options: [{ id: "s_todo", name: "Todo" }, { id: "s_prog", name: "In progress" }] },
  fields: [
    { id: "F_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "s_todo", name: "Todo" }, { id: "s_prog", name: "In progress" }] },
    { id: "F_PRI", name: "Priority", dataType: "SINGLE_SELECT", options: [{ id: "p_hi", name: "High" }] },
  ],
  items: [],
};

describe("column limit helpers", () => {
  const stored = [{ fieldId: "F_STATUS", optionId: "s_prog", limit: 3 }];
  it("finds a column's limit, 0 for none or the no-value column", () => {
    expect(limitFor(stored, "F_STATUS", "s_prog")).toBe(3);
    expect(limitFor(stored, "F_STATUS", "s_todo")).toBe(0);
    expect(limitFor(stored, "F_STATUS", null)).toBe(0);
  });
  it("sends only what changed, with 0 for a cleared box", () => {
    expect(limitChanges(stored, "F_STATUS", { s_todo: "", s_prog: "3" })).toEqual([]);
    expect(limitChanges(stored, "F_STATUS", { s_todo: "5", s_prog: "" })).toEqual([
      { optionId: "s_todo", limit: 5 },
      { optionId: "s_prog", limit: 0 },
    ]);
  });
  it("accepts blank or 1 to 999", () => {
    expect(["", " ", "1", "999"].every(validLimit)).toBe(true);
    expect(["0", "1000", "2.5", "x", "-1"].some(validLimit)).toBe(false);
  });
});

describe("ColumnLimits", () => {
  it("lists Status first with each option's limit, saves the changes, and passes axe", async () => {
    vi.mocked(api.columnLimits).mockResolvedValue({ limits: [{ fieldId: "F_STATUS", optionId: "s_prog", limit: 3 }] });
    vi.mocked(api.setColumnLimit).mockResolvedValue(undefined);
    const { container } = render(<ColumnLimits project={PROJECT} />);
    const status = await screen.findByRole("form", { name: "Column limits for Status" });
    expect(screen.getAllByRole("group").map((g) => g.querySelector("legend")?.textContent)).toEqual(["Status", "Priority"]);
    expect((within(status).getByLabelText("In progress") as HTMLInputElement).value).toBe("3");
    const save = within(status).getByRole("button", { name: "Save Status limits" });
    expect((save as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(within(status).getByLabelText("Todo"), { target: { value: "5" } });
    fireEvent.change(within(status).getByLabelText("In progress"), { target: { value: "" } });
    fireEvent.click(save);
    await waitFor(() => expect(api.setColumnLimit).toHaveBeenCalledTimes(2));
    expect(api.setColumnLimit).toHaveBeenCalledWith("PVT_1", "F_STATUS", "s_todo", 5);
    expect(api.setColumnLimit).toHaveBeenCalledWith("PVT_1", "F_STATUS", "s_prog", 0);
    await expectNoAxeViolations(container);
  });

  it("marks a value out of range and keeps Save off", async () => {
    vi.mocked(api.columnLimits).mockResolvedValue({ limits: [] });
    render(<ColumnLimits project={PROJECT} />);
    const status = await screen.findByRole("form", { name: "Column limits for Status" });
    fireEvent.change(within(status).getByLabelText("Todo"), { target: { value: "0" } });
    expect(within(status).getByLabelText("Todo").getAttribute("aria-invalid")).toBe("true");
    expect((within(status).getByRole("button", { name: "Save Status limits" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says why when GitHub refuses the change", async () => {
    vi.mocked(api.columnLimits).mockResolvedValue({ limits: [] });
    vi.mocked(api.setColumnLimit).mockRejectedValue(new ApiError(403, "You need write access to this project to set column limits"));
    render(<ColumnLimits project={PROJECT} />);
    const status = await screen.findByRole("form", { name: "Column limits for Status" });
    fireEvent.change(within(status).getByLabelText("Todo"), { target: { value: "2" } });
    fireEvent.click(within(status).getByRole("button", { name: "Save Status limits" }));
    expect(await screen.findByText("You need write access to this project to set column limits", { selector: "p.error" })).toBeTruthy();
  });
});
