// Helpers for the DOM tests (*.dom.test.tsx). They run under jsdom, which has no native <dialog> methods, and they
// run axe-core on a rendered container.
import axe from "axe-core";
import { expect } from "vitest";

/**
 * Runs axe on a rendered container and expects no violations. Colour contrast is off because jsdom computes no
 * layout, so that rule is checked in a browser instead. A failure lists the violated rule ids.
 */
export async function expectNoAxeViolations(container: Element): Promise<void> {
  const { violations } = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  expect(
    violations.map((violation) => violation.id),
    "axe violation ids",
  ).toEqual([]);
}

/**
 * jsdom has no showModal or close on <dialog>, and Dialog calls both. These stand-ins set the open attribute and fire
 * `close`, which is enough for a dialog to open and close in a test. They do not move focus: the browser's focus
 * handling when a modal opens and closes is not modelled here.
 */
export function shimDialogMethods(): void {
  const proto = globalThis.HTMLDialogElement?.prototype;
  if (!proto || typeof proto.showModal === "function") return;
  proto.showModal = function showModal(this: HTMLDialogElement) {
    this.open = true;
  };
  proto.close = function close(this: HTMLDialogElement) {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
}

/**
 * Escape on a modal dialog. The browser fires a cancelable `cancel` event first, and closes the dialog only when no
 * listener prevented it. The key press that the browser turns into this event is not tested here.
 */
export function pressEscape(dialog: HTMLElement): void {
  const cancel = new Event("cancel", { cancelable: true });
  dialog.dispatchEvent(cancel);
  if (!cancel.defaultPrevented) (dialog as HTMLDialogElement).close();
}

/**
 * jsdom has no Popover API (showPopover, hidePopover, togglePopover), and Zubra's dropdown-menu calls hidePopover
 * when an item is picked. These stand-ins set or clear the open state and fire `toggle` with newState, which is
 * enough to pick a menu item in a test. Placement and light dismiss are not modelled here.
 */
export function shimPopoverMethods(): void {
  const proto = globalThis.HTMLElement?.prototype as (HTMLElement & { showPopover?: () => void }) | undefined;
  if (!proto || typeof proto.showPopover === "function") return;
  const open = new WeakSet<HTMLElement>();
  const toggle = (el: HTMLElement, next: boolean) => {
    if (open.has(el) === next) return;
    if (next) open.add(el);
    else open.delete(el);
    const event = new Event("toggle") as Event & { newState: string; oldState: string };
    event.newState = next ? "open" : "closed";
    event.oldState = next ? "closed" : "open";
    el.dispatchEvent(event);
  };
  Object.assign(proto, {
    showPopover(this: HTMLElement) {
      toggle(this, true);
    },
    hidePopover(this: HTMLElement) {
      toggle(this, false);
    },
    togglePopover(this: HTMLElement) {
      toggle(this, !open.has(this));
    },
  });
}
