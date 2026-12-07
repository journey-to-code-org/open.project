// @vitest-environment jsdom
import type { Project } from "@open-project/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations } from "../../test-dom";
import { FilterBar } from "./FilterBar";
import { DEFAULT_VIEW } from "./view-model";

afterEach(cleanup);

const PROJECT: Project = {
  id: "PVT_1",
  number: 1,
  title: "Roadmap",
  url: "u",
  closed: false,
  public: false,
  owner: "acme",
  status: { id: "F_STATUS", options: [{ id: "s1", name: "Todo" }] },
  fields: [],
  items: [],
};

describe("FilterBar", () => {
  it("has a Filters button that opens the filters on a narrow screen and counts the ones set", async () => {
    const { container } = render(<FilterBar project={PROJECT} state={{ ...DEFAULT_VIEW, status: "s1", label: "bug" }} showGrouping onChange={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: "Filters (2)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The button controls the panel holding the filters (CSS hides it on a narrow screen until expanded).
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(panel.contains(screen.getByLabelText("Status"))).toBe(true);
    expect(panel.contains(screen.getByLabelText("Search"))).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("form")!.classList.contains("expanded")).toBe(true);
    await expectNoAxeViolations(container);
  });

  it("names the button without a count when no filter is set", () => {
    render(<FilterBar project={PROJECT} state={DEFAULT_VIEW} showGrouping={false} onChange={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy();
  });
});
