import type { Group } from "./view-model";

/** What picking a card menu item does. */
export type CardAction = { kind: "edit" } | { kind: "move"; direction: "up" | "down" } | { kind: "group"; key: string };

export interface CardMenuItem {
  value: string;
  label: string;
  disabled?: boolean;
  action: CardAction;
}

/**
 * The card's actions menu: Edit, Move up and Move down, then "Move to" each other column. These are the
 * keyboard's way to do everything a drag does. A redacted item (no access) gets no menu.
 */
export function cardMenu(input: { moveGroups: Group[]; currentGroup: string; canMoveUp: boolean; canMoveDown: boolean; redacted: boolean }): CardMenuItem[] {
  if (input.redacted) return [];
  const items: CardMenuItem[] = [
    { value: "edit", label: "Edit…", action: { kind: "edit" } },
    { value: "up", label: "Move up", disabled: !input.canMoveUp, action: { kind: "move", direction: "up" } },
    { value: "down", label: "Move down", disabled: !input.canMoveDown, action: { kind: "move", direction: "down" } },
  ];
  if (input.moveGroups.length > 1) {
    for (const g of input.moveGroups) {
      if (g.key === input.currentGroup) continue;
      items.push({ value: `group:${g.key}`, label: `Move to ${g.title}`, action: { kind: "group", key: g.key } });
    }
  }
  return items;
}
