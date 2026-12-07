import type { Project, ProjectItem } from "@open-project/core";
import { useId, type DragEvent } from "react";
import { LabelChip } from "../../components/LabelChip";
import DropdownMenu from "../../zubra/dropdown-menu.zb";
import { cardMenu, type CardAction } from "./card-menu";
import { editableFields, itemTitle, labelsOf, valueOf, type Group } from "./view-model";

export interface CardProps {
  item: ProjectItem;
  project: Project;
  /** The groups the menu can move the card to (the board's grouping, or Status when ungrouped). */
  moveGroups: Group[];
  currentGroup: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  /** Shown instead of the draft title while a title save is in flight. */
  pendingTitle?: string;
  onAction: (action: CardAction) => void;
  onDragStart: (event: DragEvent) => void;
}

/**
 * One item on the board. Labels and milestone are read-only here; they are edited on the issue or pull request page (D46).
 * Everything a drag does is also in the card's actions menu (a Zubra dropdown-menu: arrow keys, typing to jump,
 * Escape), so the board works from the keyboard: Edit, Move up, Move down, and Move to each other column.
 */
export function Card({ item, project, moveGroups, currentGroup, canMoveUp, canMoveDown, pendingTitle, onAction, onDragStart }: CardProps) {
  const headingId = useId();
  const c = item.content;
  const title = c.type === "DRAFT_ISSUE" && pendingTitle !== undefined ? pendingTitle : itemTitle(item);
  const values = editableFields(project)
    .map((f) => ({ field: f, value: valueOf(item, f.id) }))
    .filter((x) => x.value && x.value.display);
  const labels = labelsOf(item);
  const redacted = c.type === "REDACTED";
  const linked = c.type === "ISSUE" || c.type === "PULL_REQUEST";
  const menu = cardMenu({ moveGroups, currentGroup, canMoveUp, canMoveDown, redacted });

  return (
    <article
      className={`pj-card${item.isArchived ? " archived" : ""}`}
      aria-labelledby={headingId}
      tabIndex={-1}
      data-item-id={item.id}
      draggable={!redacted}
      onDragStart={onDragStart}
    >
      <div className="pj-card-top">
        {c.type === "DRAFT_ISSUE" && <span className="pill">Draft</span>}
        {linked && <span className={`pill ${c.state.toLowerCase()}`}>{c.type === "PULL_REQUEST" ? "PR" : "Issue"}</span>}
        {item.isArchived && <span className="pill">Archived</span>}
        {linked && (
          <span className="pj-card-ref" title={`${c.repository}#${c.number}`}>
            {repoName(c.repository)}#{c.number}
          </span>
        )}
      </div>
      <h3 id={headingId} className="pj-card-title">
        {linked ? (
          <a href={c.url} target="_blank" rel="noopener noreferrer">
            {title}
          </a>
        ) : redacted ? (
          <span className="muted">{title}</span>
        ) : (
          <button type="button" className="pj-card-open" onClick={() => onAction({ kind: "edit" })}>
            {title}
          </button>
        )}
      </h3>
      {linked && c.milestone && <p className="muted small pj-card-line">Milestone: {c.milestone.title}</p>}
      {labels.length > 0 && (
        <ul className="pj-labels" aria-label="Labels">
          {labels.map((l) => (
            <li key={l.id}>
              <LabelChip name={l.name} color={l.color} />
            </li>
          ))}
        </ul>
      )}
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
      <div className="pj-card-foot">
        {item.assignees.length > 0 ? (
          <ul className="pj-assignees" aria-label="Assignees">
            {item.assignees.map((a) => (
              <li key={a.id} title={`@${a.login}`}>
                <span className="pj-avatar" aria-hidden="true">
                  {a.login.slice(0, 2).toUpperCase()}
                </span>
                <span className="sr-only">@{a.login}</span>
              </li>
            ))}
          </ul>
        ) : (
          <span />
        )}
        {menu.length > 0 && (
          <DropdownMenu
            className="pj-card-menu"
            data-control="actions"
            items={menu.map(({ value, label, disabled }) => ({ value, label, disabled }))}
            onItemselect={(event: CustomEvent<unknown>) => {
              const picked = menu.find((m) => m.value === event.detail);
              if (picked) onAction(picked.action);
            }}
          >
            <span slot="label">
              <span aria-hidden="true">⋯</span>
              <span className="sr-only">Actions for {title}</span>
            </span>
          </DropdownMenu>
        )}
      </div>
    </article>
  );
}

/** "open.project" from "journey-to-code-org/open.project": the owner is the same on nearly every card. */
function repoName(repository: string): string {
  const slash = repository.indexOf("/");
  return slash >= 0 ? repository.slice(slash + 1) : repository;
}
