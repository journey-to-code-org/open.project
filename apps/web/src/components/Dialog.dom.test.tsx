// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations, pressEscape, shimDialogMethods } from "../test-dom";
import { Dialog } from "./Dialog";

shimDialogMethods();
afterEach(cleanup);

const TITLE = "Delete draft?";
const DESCRIPTION = "This cannot be undone.";

function renderDialog(onClose: () => void, busy = false) {
  return render(
    <Dialog open title={TITLE} description={DESCRIPTION} onClose={onClose} busy={busy}>
      <button type="button">Keep it</button>
    </Dialog>,
  );
}

describe("Dialog", () => {
  it("is named by its title and described by its description, with no axe violations", async () => {
    const { container } = renderDialog(() => undefined);
    const dialog = screen.getByRole("dialog", { name: TITLE });
    const description = document.getElementById(dialog.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toBe(DESCRIPTION);
    await expectNoAxeViolations(container);
  });

  it("closes on Escape and reports the close to its parent", () => {
    const onClose = vi.fn();
    renderDialog(onClose);
    const dialog = screen.getByRole("dialog", { name: TITLE });
    pressEscape(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog.hasAttribute("open")).toBe(false);
  });

  it("ignores Escape and disables Close while busy, so the result stays visible", () => {
    const onClose = vi.fn();
    renderDialog(onClose, true);
    const dialog = screen.getByRole("dialog", { name: TITLE });
    pressEscape(dialog);
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(screen.getByRole("button", { name: "Close" }).hasAttribute("disabled")).toBe(true);
  });

  it("closes from its Close button and reports the close to its parent", () => {
    const onClose = vi.fn();
    renderDialog(onClose);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
