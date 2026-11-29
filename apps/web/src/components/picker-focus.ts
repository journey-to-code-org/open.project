/**
 * Where keyboard focus goes after a chip is removed from the assignee picker: the chip that took the removed
 * one's place (the next one), or the search input (-1) when the removed chip was the last. Without this the
 * focused remove button is unmounted and focus falls to the page or the dialog.
 */
export function chipFocusAfterRemove(removedIndex: number, countBefore: number): number {
  const remaining = countBefore - 1;
  if (removedIndex < 0 || remaining <= 0) return -1;
  return removedIndex < remaining ? removedIndex : -1;
}
