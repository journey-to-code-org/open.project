// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../api";
import { MilestonesTab } from "./MilestonesTab";

vi.mock("../../api", () => ({ milestones: vi.fn(), createMilestone: vi.fn() }));
vi.mock("../../live", () => ({ useLiveInvalidation: () => ({ status: "live" }) }));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

const info = { id: "R", owner: "acme", name: "widgets", nameWithOwner: "acme/widgets", visibility: "PRIVATE", defaultBranch: "main", archived: false, viewerPermission: "ADMIN", hasDiscussionsEnabled: true, hasIssuesEnabled: true, denyWrites: [], releaseConfigured: false } as const;
const ms = (number: number, title: string, dueOn: string | null, state: "OPEN" | "CLOSED" = "OPEN") => ({ id: `M${number}`, number, title, state, dueOn, description: null, openIssues: 1, closedIssues: 1 });

describe("MilestonesTab", () => {
  it("lists milestones first; the new-milestone form opens from its button and closes on Cancel", async () => {
    vi.mocked(api.milestones).mockResolvedValue({ milestones: [ms(1, "v1", null)] });
    render(<MilestonesTab owner="acme" repo="widgets" info={{ ...info, denyWrites: [] }} />);
    expect(await screen.findByRole("heading", { name: "v1" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "New milestone" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New milestone" }));
    const form = within(screen.getByRole("form", { name: "New milestone" }));
    expect(document.activeElement).toBe(form.getByLabelText("Title"));
    fireEvent.click(form.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form", { name: "New milestone" })).toBeNull();
  });

  it("marks an open milestone past its due date as overdue, and no other", async () => {
    vi.mocked(api.milestones).mockResolvedValue({ milestones: [ms(1, "late", "2020-01-01T00:00:00Z"), ms(2, "later", "2999-01-01T00:00:00Z"), ms(3, "shipped", "2020-01-01T00:00:00Z", "CLOSED")] });
    render(<MilestonesTab owner="acme" repo="widgets" info={{ ...info, denyWrites: [] }} />);
    await screen.findByRole("heading", { name: "late" });
    const overdue = screen.getAllByText("Overdue");
    expect(overdue).toHaveLength(1);
    expect(overdue[0]?.closest("li")?.textContent).toContain("late");
  });

  it("has no new-milestone button where the release configuration turns milestone changes off", async () => {
    vi.mocked(api.milestones).mockResolvedValue({ milestones: [] });
    render(<MilestonesTab owner="acme" repo="widgets" info={{ ...info, denyWrites: ["milestones"] }} />);
    await screen.findByText(/No open milestones/);
    expect(screen.queryByRole("button", { name: "New milestone" })).toBeNull();
  });
});
