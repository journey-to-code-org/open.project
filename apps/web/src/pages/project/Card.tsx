import type { Project, ProjectItem } from "@open-project/core";
import { useId, type DragEvent } from "react";
import { CommitSelect } from "../../components/CommitSelect";
import { LabelChip } from "../../components/LabelChip";
import { editableFields, itemTitle, labelsOf, valueOf, type Group } from "./view-model";

export interface CardProps {
  item: ProjectItem;
  project: Project;
  /** The groups the "Move to" control offers (the board's grouping, or Status when ungrouped). */
  moveGroups: Group[];
  moveLabel: string;
  currentGroup: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  /** Shown instead of the draft title while a title save is in flight. */
  pendingTitle?: string;
  /** Writes the move. Arrowing through the options sends only the final one (CommitSelect). */
  onMoveToGroup: (groupKey: string) => Promise<unknown>;
  onMove: (direction: "up" | "down") => void;
  onOpen: () => void;
  onDragStart: (event: DragEvent) => void;
  onDropBefore: (event: DragEvent) => void;
}

/**
 * One item on the board. Labels and milestone are read-only here; they are edited on the issue or pull request page (D46). Every control is a native element
 * with a label, so the card works with a keyboard: "Move to" changes the column, and Move up and Move down
 * reorder inside the column, the same writes a drag makes.
 */
export function Card({ item, project, moveGroups, moveLabel, currentGroup, canMoveUp, canMoveDown, pendingTitle, onMoveToGroup, onMove, onOpen, onDragStart, onDropBefore }: CardProps) {
  const headingId = useId();
  const moveId = useId();
  const c = item.content;
  const title = c.type === "DRAFT_ISSUE" && pendingTitle !== undefined ? pendingTitle : itemTitle(item);
  const values = editableFields(project)
    .map((f) => ({ field: f, value: valueOf(item, f.id) }))
    .filter((x) => x.value && x.value.display);
  const labels = labelsOf(item);
  const redacted = c.type === "REDACTED";

  return (
    <article
      className={`card pj-card${item.isArchived ? " archived" : ""}`}
      aria-labelledby={headingId}
      tabIndex={-1}
      data-item-id={item.id}
      draggable={!redacted}
      onDragStart={onDragStart}
      onDragOver={(event) => event.preventDefault()}
      onDrop={onDropBefore}
    >
      <h3 id={headingId} className="pj-card-title">
        {c.type === "DRAFT_ISSUE" && <span className="pill">Draft</span>}
        {(c.type === "ISSUE" || c.type === "PULL_REQUEST") && <span className={`pill ${c.state.toLowerCase()}`}>{c.type === "PULL_REQUEST" ? "PR" : "Issue"}</span>}
        {item.isArchived && <span className="pill">Archived</span>}{" "}
        {c.type === "ISSUE" || c.type === "PULL_REQUEST" ? (
          <a href={c.url} target="_blank" rel="noopener noreferrer">
            {title}
          </a>
        ) : (
          <span className={redacted ? "muted" : undefined}>{title}</span>
        )}
      </h3>
      {(c.type === "ISSUE" || c.type === "PULL_REQUEST") && (
        <p className="muted small pj-card-ref">
          {c.repository}#{c.number}
          {c.milestone && <> · Milestone: {c.milestone.title}</>}
        </p>
      )}
      {labels.length > 0 && (
        <ul className="pj-labels" aria-label="Labels">
          {labels.map((l) => (
            <li key={l.id}>
              <LabelChip name={l.name} color={l.color} />
            </li>
          ))}
        </ul>
      )}
      {item.assignees.length > 0 && <p className="muted small">Assigned: {item.assignees.map((a) => `@${a.login}`).join(", ")}</p>}
      {values.length > 0 && (
        <dl className="pj-values small">
          {values.map(({ field, value }) => (
            <div key={field.id}>
              <dt>{field.name}</dt>
              <dd>{value!.display}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="pj-card-actions">
        {!redacted && moveGroups.length > 1 && (
          <span className="pj-move">
            <label htmlFor={moveId} className="sr-only">
              {moveLabel} for {title}
            </label>
            <CommitSelect id={moveId} data-control="move" value={currentGroup} onCommit={onMoveToGroup}>
              {moveGroups.map((g) => (
                <option key={g.key} value={g.key}>
                  {g.title}
                </option>
              ))}
            </CommitSelect>
          </span>
        )}
        <button type="button" className="icon-button pj-small-button" data-control="up" disabled={redacted || !canMoveUp} aria-label={`Move ${title} up`} onClick={() => onMove("up")}>
          <span aria-hidden="true">↑</span>
        </button>
        <button type="button" className="icon-button pj-small-button" data-control="down" disabled={redacted || !canMoveDown} aria-label={`Move ${title} down`} onClick={() => onMove("down")}>
          <span aria-hidden="true">↓</span>
        </button>
        <button type="button" className="button" data-control="edit" onClick={onOpen} aria-label={`Edit ${title}`}>
          Edit
        </button>
      </div>
    </article>
  );
}
