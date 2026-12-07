// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { analytics, type AnalyticsResult } from "../../api/planning";
import { expectNoAxeViolations } from "../../test-dom";
import { Analytics } from "./Analytics";

vi.mock("../../api/planning", () => ({ analytics: vi.fn() }));
afterEach(cleanup);

const RESULT: AnalyticsResult = {
  throughput: [
    { weekStart: "2026-11-16", count: 2, issues: 1, pulls: 1 },
    { weekStart: "2026-11-23", count: 5, issues: 3, pulls: 2 },
    { weekStart: "2026-11-30", count: 3, issues: 2, pulls: 1 },
  ],
  cycleTime: { count: 10, medianDays: 3.5, p85Days: 8 },
  wip: [
    { status: "Todo", count: 4 },
    { status: "In progress", count: 2 },
    { status: "Done", count: 6 },
  ],
};

describe("Analytics", () => {
  it("draws throughput as a Zubra line-chart and items by status as a donut-chart, with the numbers a click away", async () => {
    vi.mocked(analytics).mockResolvedValue(RESULT);
    const { container } = render(<Analytics projectId="PVT_1" />);
    // The line chart names its range in whole numbers (digits 0), not prices.
    expect(await screen.findByRole("img", { name: "Finished per week: 3 points from 2 to 5" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Items on the board by status" })).toBeTruthy();
    // The donut's legend is a list of toggle buttons, one per status.
    expect(screen.getByRole("button", { name: /Todo/, pressed: false })).toBeTruthy();

    const numbers = screen.getAllByText("Show the numbers")[0]!.closest("details")!;
    expect(numbers.open).toBe(false);
    fireEvent.click(within(numbers).getByText("Show the numbers"));
    expect(within(numbers).getByRole("rowheader", { name: "2026-11-23" })).toBeTruthy();
    await expectNoAxeViolations(container);
  });
});
