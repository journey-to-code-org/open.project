// The rules that keep a native <dialog> and its `open` prop in step (components/Dialog.tsx).

export interface DialogElement {
  readonly open: boolean;
  showModal(): void;
  close(): void;
}

/**
 * Makes the element match the prop. Dialog runs this after every render, not only when `open` changes: if
 * the element was closed natively (Escape) while the parent kept `open` true, the next render shows it again
 * instead of leaving a closed dialog whose state says open, which no later click could reopen.
 */
export function syncDialog(element: DialogElement | null, open: boolean): void {
  if (!element) return;
  if (open && !element.open) element.showModal();
  if (!open && element.open) element.close();
}

/** Escape fires `cancel` first. While a write is running the dialog must stay open, so its result is seen. */
export function handleDialogCancel(event: { preventDefault(): void }, busy: boolean): void {
  if (busy) event.preventDefault();
}
