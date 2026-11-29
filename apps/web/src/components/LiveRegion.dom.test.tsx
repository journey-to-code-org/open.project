// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectNoAxeViolations } from "../test-dom";
import { LiveRegion } from "./LiveRegion";

afterEach(cleanup);

describe("LiveRegion", () => {
  it("is a polite status region that announces a message set after mount", async () => {
    const { container, rerender } = render(<LiveRegion message={null} />);
    const region = screen.getByRole("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.getAttribute("aria-atomic")).toBe("true");
    expect(region.textContent).toBe("");
    rerender(<LiveRegion message="Link removed" />);
    await waitFor(() => expect(region.textContent).toBe("Link removed"));
    await expectNoAxeViolations(container);
  });

  it("is an assertive alert when the tone is alert", async () => {
    const { container } = render(<LiveRegion message="Could not save" tone="alert" />);
    const region = screen.getByRole("alert");
    expect(region.getAttribute("aria-live")).toBe("assertive");
    expect(region.textContent).toBe("Could not save");
    await expectNoAxeViolations(container);
  });
});
