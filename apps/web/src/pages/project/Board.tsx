import type { Project, ProjectItem } from "@open-project/core";
import { useId, useRef, useState } from "react";
import * as api from "../../api";
import KanbanColumn from "../../zubra/kanban-column.zb";
import type { ColumnLimitView } from "../../api/projects";
import { Card } from "./Card";
import { limitFor } from "./ColumnLimits";
import type { CardAction } from "./card-menu";
import { addDraftToGroup, moveToGroup, type ProjectOps } from "./ops";
import { dropPosition, groupItems, groupKeyOf, itemTitle, moveWithinColumn, type Group } from "./view-model";

export interface BoardProps {
  project: Project;
  /** The filtered items, in project order. */
  items: ProjectItem[];
  /** "status", a single-select field id, or NONE. */
  group: string;
  ops: ProjectOps;
  pendingTitles: Record<string, string>;
  /** Drafts on a public project are public writes, so adding one sends the confirmation (D48). */
  projectPublic: boolean;
  /** Work-in-progress limits per column (Settings, Column limits). */
  limits?: ColumnLimitView[];
}

/** The drag data a card carries: Zubra's kanban-column reads this type and reports the drop as `carddrop`. */
export const CARD_DRAG_TYPE = "application/x-card";

/**
 * Columns are the groups of the current grouping (Status by default), each a Zubra kanban-column: a labelled
 * section with a heading and count, and a drop zone. Dropping a card in another column sets that field; dropping
 * it among a column's cards puts it there (moveItem). The card's actions menu makes the same writes from the
 * keyboard. Each column has an "Add a draft" button that creates the draft already in that column.
 */
export function Board({ project, items, group, ops, pendingTitles, projectPublic, limits = [] }: BoardProps) {
  const groups = groupItems(project, items, group);
  const grouped = groups[0]?.fieldId !== null;
  // Without grouping, the card's "Move to" items still set Status.
  const moveGroups = grouped ? groups : project.status ? groupItems(project, items, "status") : [];

  const itemById = (id: string) => project.items.find((i) => i.id === id);

  const drop = async (target: Group, detail: { id: unknown; index: unknown }) => {
    const item = typeof detail.id === "string" ? itemById(detail.id) : undefined;
    if (!item) return;
    // The index counts the column's cards as rendered, which are target.items in order.
    const index = typeof detail.index === "number" ? detail.index : target.items.length;
    const beforeId = target.items[index]?.id ?? null;
    if (groupKeyOf(item, groups) !== target.key && target.fieldId) {
      const failed = await moveToGroup(ops, project, item, target, { itemId: item.id });
      if (failed !== null) return;
    }
    const position = dropPosition(project.items, target.items, item.id, beforeId);
    if (position) {
      await ops.run(`Moved "${itemTitle(item)}"`, () => api.moveItem(project.id, item.id, position.afterItemId), { itemId: item.id });
    }
  };

  const act = (item: ProjectItem, column: Group, action: CardAction) => {
    switch (action.kind) {
      case "edit":
        return ops.openItem(item.id);
      case "move": {
        const position = moveWithinColumn(project.items, column.items, item.id, action.direction);
        if (!position) return;
        void ops.run(`Moved "${itemTitle(item)}" ${action.direction}`, () => api.moveItem(project.id, item.id, position.afterItemId), {
          itemId: item.id,
          control: "actions",
        });
        return;
      }
      case "group": {
        const target = moveGroups.find((x) => x.key === action.key);
        if (target) void moveToGroup(ops, project, item, target, { itemId: item.id, control: "actions" });
        return;
      }
    }
  };

  return (
    <div className="pj-board" role="region" aria-label="Board columns" tabIndex={0}>
      {groups.map((g) => (
        <KanbanColumn key={g.key} className="pj-column" data-group={g.key} heading={g.title} count={g.items.length} limit={limitFor(limits, g.fieldId, g.optionId)} onCarddrop={(event) => void drop(g, event.detail)}>
          {g.items.map((item, index) => (
            <Card
              key={item.id}
              item={item}
              project={project}
              moveGroups={moveGroups}
              currentGroup={groupKeyOf(item, moveGroups)}
              canMoveUp={index > 0}
              canMoveDown={index < g.items.length - 1}
              pendingTitle={pendingTitles[item.id]}
              onAction={(action) => act(item, g, action)}
              onDragStart={(event) => {
                event.dataTransfer.setData(CARD_DRAG_TYPE, item.id);
                event.dataTransfer.setData("text/plain", itemTitle(item));
                event.dataTransfer.effectAllowed = "move";
              }}
            />
          ))}
          <ColumnAdd slot="actions" group={g} onAdd={(title) => addDraftToGroup(ops, project, g, title, projectPublic)} />
        </KanbanColumn>
      ))}
    </div>
  );
}

/** "Add a draft" under a column's cards: a button that opens a one-line form, kept open to add several in a row. */
function ColumnAdd({ slot, group, onAdd }: { slot: string; group: Group; onAdd: (title: string) => Promise<string | null> }) {
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  if (!open) {
    return (
      <div slot={slot} className="pj-column-add">
        <button
          ref={opener}
          type="button"
          className="pj-column-add-button"
          onClick={() => {
            setOpen(true);
            setTimeout(() => input.current?.focus(), 0);
          }}
        >
          <span aria-hidden="true">+</span> Add a draft <span className="sr-only">to {group.title}</span>
        </button>
      </div>
    );
  }

  const close = () => {
    setOpen(false);
    setTitle("");
    setTimeout(() => opener.current?.focus(), 0);
  };

  return (
    <form
      slot={slot}
      className="pj-column-add"
      aria-label={`Add a draft to ${group.title}`}
      onSubmit={async (event) => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!trimmed || busy) return;
        setBusy(true);
        const failed = await onAdd(trimmed);
        setBusy(false);
        if (failed === null) setTitle("");
        setTimeout(() => input.current?.focus(), 0);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
    >
      <label htmlFor={inputId} className="sr-only">
        Draft title for {group.title}
      </label>
      <input ref={input} id={inputId} value={title} maxLength={256} disabled={busy} placeholder="Draft title" onChange={(event) => setTitle(event.target.value)} />
      <div className="pj-column-add-actions">
        <button type="submit" className="button primary" disabled={busy || !title.trim()}>
          {busy ? "Adding…" : "Add"}
        </button>
        <button type="button" className="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
