import { describe, expect, it, vi } from "vitest";
import { handleDialogCancel, syncDialog, type DialogElement } from "./dialog-sync";

function fakeDialog(): DialogElement & { open: boolean; shows: number } {
  const el = {
    open: false,
    shows: 0,
    showModal() {
      el.open = true;
      el.shows++;
    },
    close() {
      el.open = false;
    },
  };
  return el;
}

describe("handleDialogCancel", () => {
  it("blocks Escape while a write is running", () => {
    const event = { preventDefault: vi.fn() };
    handleDialogCancel(event, true);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("lets Escape close the dialog otherwise", () => {
    const event = { preventDefault: vi.fn() };
    handleDialogCancel(event, false);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
});

describe("syncDialog", () => {
  it("shows the dialog again when it was closed natively while the parent kept it open", () => {
    // Close issue on a public repository: the confirm is open and its write is running.
    const el = fakeDialog();
    syncDialog(el, true);
    expect(el.shows).toBe(1);
    // Escape got through; usePublicConfirm ignores the close while busy, so `open` stays true.
    el.close();
    // The write fails and busy goes false: that render must show the dialog (and its error) again.
    syncDialog(el, true);
    expect(el.open).toBe(true);
    expect(el.shows).toBe(2);
  });

  it("closes the element when the prop closes, and does nothing when they agree", () => {
    const el = fakeDialog();
    syncDialog(el, true);
    syncDialog(el, true);
    expect(el.shows).toBe(1);
    syncDialog(el, false);
    expect(el.open).toBe(false);
    syncDialog(null, true);
  });
});
