import type { Project, ProjectItem } from "@open-project/core";
import { useId, useRef, type DragEvent, type ReactNode } from "react";
import * as api from "../../api";
import { Card } from "./Card";
import { moveToGroup, type ProjectOps } from "./ops";
import { NONE, dropPosition, groupItems, groupKeyOf, itemTitle, moveWithinColumn, selectFields, type Group } from "./view-model";

export interface BoardProps {
  project: Project;
  /** The filtered items, in project order. */
  items: ProjectItem[];
  /** "status", a single-select field id, or NONE. */
  group: string;
  ops: ProjectOps;
  pendingTitles: Record<string, string>;
}

/**
 * Columns are the groups of the current grouping (Status by default). Moving a card to another column sets
 * that field; Move up and Move down reorder inside a column (moveItem). Dragging a card makes the same writes.
 * Each column is a list section with a heading, so screen readers can move between columns by heading.
 */
export function Board({ project, items, group, ops, pendingTitles }: BoardProps) {
  const groups = groupItems(project, items, group);
  const grouped = groups[0]?.fieldId !== null;
  // Without grouping, the card's "Move to" control still sets Status.
  const moveGroups = grouped ? groups : project.status ? groupItems(project, items, "status") : [];
  const moveField = grouped ? (group === "status" ? "Status" : (selectFields(project).find((f) => f.id === group)?.name ?? "Status")) : "Status";
  const dragged = useRef<string | null>(null);

  const itemById = (id: string) => project.items.find((i) => i.id === id);

  const drop = async (event: DragEvent, target: Group, beforeId: string | null) => {
    event.preventDefault();
    event.stopPropagation();
    const id = dragged.current ?? event.dataTransfer.getData("text/plain");
    dragged.current = null;
    const item = id ? itemById(id) : undefined;
    if (!item) return;
    const fromKey = groupKeyOf(item, groups);
    if (fromKey !== target.key && target.fieldId) {
      const failed = await moveToGroup(ops, project, item, target, { itemId: item.id });
      if (failed !== null) return;
    }
    const position = dropPosition(project.items, target.items, item.id, beforeId);
    if (position) {
      await ops.run(`Moved "${itemTitle(item)}"`, () => api.moveItem(project.id, item.id, position.afterItemId), { itemId: item.id });
    }
  };

  return (
    <div className="pj-board" role="region" aria-label="Board columns" tabIndex={0}>
      {groups.map((g) => (
        <Column key={g.key} group={g}>
          {(headingId) => (
            <ul
              className="pj-column-list"
              aria-labelledby={headingId}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => void drop(event, g, null)}
            >
              {g.items.map((item, index) => (
                <li key={item.id}>
                  <Card
                    item={item}
                    project={project}
                    moveGroups={moveGroups}
                    moveLabel={moveField}
                    currentGroup={groupKeyOf(item, moveGroups)}
                    canMoveUp={index > 0}
                    canMoveDown={index < g.items.length - 1}
                    pendingTitle={pendingTitles[item.id]}
                    onMoveToGroup={async (key) => {
                      const target = moveGroups.find((x) => x.key === key);
                      if (target) await moveToGroup(ops, project, item, target, { itemId: item.id, control: "move" });
                    }}
                    onMove={(direction) => {
                      const position = moveWithinColumn(project.items, g.items, item.id, direction);
                      if (!position) return;
                      void ops.run(`Moved "${itemTitle(item)}" ${direction}`, () => api.moveItem(project.id, item.id, position.afterItemId), {
                        itemId: item.id,
                        control: direction,
                      });
                    }}
                    onOpen={() => ops.openItem(item.id)}
                    onDragStart={(event) => {
                      dragged.current = item.id;
                      event.dataTransfer.setData("text/plain", item.id);
                      event.dataTransfer.effectAllowed = "move";
                    }}
                    onDropBefore={(event) => void drop(event, g, item.id)}
                  />
                </li>
              ))}
              {g.items.length === 0 && <li className="muted small pj-empty">{g.key === NONE && grouped ? "Nothing here" : "No items"}</li>}
            </ul>
          )}
        </Column>
      ))}
    </div>
  );
}

function Column({ group, children }: { group: Group; children: (headingId: string) => ReactNode }) {
  const headingId = useId();
  return (
    <section className="pj-column" aria-labelledby={headingId}>
      <h2 id={headingId} className="pj-column-title" tabIndex={-1} data-group={group.key}>
        {group.title} <span className="muted">{group.items.length}</span>
      </h2>
      {children(headingId)}
    </section>
  );
}
