import type { Actor, Project, ProjectItem } from "@open-project/core";
import { useEffect, useId, useState } from "react";
import * as api from "../../api";
import { ApiError } from "../../api/client";
import { AssigneePicker } from "../../components/AssigneePicker";
import { CommitSelect } from "../../components/CommitSelect";
import { Dialog } from "../../components/Dialog";
import { LabelChip } from "../../components/LabelChip";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { DraftEditor } from "./DraftEditor";
import { FieldEditor } from "./FieldEditors";
import { assigneeSearch, type ProjectOps } from "./ops";
import { assigneeChange, editableFields, itemTitle, labelsOf, valueOf } from "./view-model";

export interface ItemDialogProps {
  project: Project;
  /** Null closes the dialog. The item is looked up in the latest read, so edits show as soon as GitHub has them. */
  item: ProjectItem | null;
  owner: string;
  projectPublic: boolean;
  ops: ProjectOps;
  onClose: () => void;
  onPromote: (itemId: string) => void;
  onRemove: (itemId: string) => void;
  onTitlePending: (itemId: string, title: string | null) => void;
}

/**
 * Sends a write; when the server answers that the content is in a PUBLIC repository (422, gate "visibility"),
 * asks the person and sends it again with visibilityConfirm "PUBLIC". The server re-reads the visibility.
 */
async function withPublicConfirm(send: (visibilityConfirm?: "PUBLIC") => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (e) {
    if (e instanceof ApiError && e.body.gate === "visibility" && globalThis.confirm?.(e.message)) return send("PUBLIC");
    throw e;
  }
}

/** Everything that can be changed on one item: draft text, Status, custom fields, assignees, archive and removal. */
export function ItemDialog(props: ItemDialogProps) {
  const { item, onClose } = props;
  return (
    <Dialog open={item !== null} title={item ? itemTitle(item) : "Item"} onClose={onClose}>
      {item && <ItemBody {...props} item={item} />}
    </Dialog>
  );
}

function ItemBody({ project, item, owner, projectPublic, ops, onClose, onPromote, onRemove, onTitlePending }: ItemDialogProps & { item: ProjectItem }) {
  const statusId = useId();
  const c = item.content;
  const redacted = c.type === "REDACTED";
  const [assignees, setAssignees] = useState<Actor[]>(item.assignees);
  const [assigneeError, setAssigneeError] = useState<string | null>(null);
  const assigneeKey = item.assignees.map((a) => a.id).join(",");

  // A re-read from GitHub replaces the picker's list.
  useEffect(() => setAssignees(item.assignees), [assigneeKey]);

  const saveAssignees = async (next: Actor[]) => {
    const change = assigneeChange(item.assignees, next);
    setAssignees(next);
    if (!change) return;
    const failed = await ops.run(`Assignees updated on "${itemTitle(item)}"`, () =>
      withPublicConfirm((confirm) => api.setAssignees(project.id, item.id, change.assigneeIds, change.expectedAssigneeIds, confirm)),
    );
    setAssigneeError(failed);
    if (failed !== null) setAssignees(item.assignees);
  };

  return (
    <div className="pj-item">
      {(c.type === "ISSUE" || c.type === "PULL_REQUEST") && (
        <p>
          <a href={c.url} target="_blank" rel="noopener noreferrer">
            {c.repository}#{c.number}
          </a>{" "}
          <span className="muted">
            {c.type === "PULL_REQUEST" ? "Pull request" : "Issue"}, {c.state.toLowerCase()}
          </span>
        </p>
      )}
      {redacted && <p className="muted">You cannot read this item on GitHub. You can still archive it or remove it from the project.</p>}
      {labelsOf(item).length > 0 && (
        <ul className="pj-labels" aria-label="Labels (read-only)">
          {labelsOf(item).map((l) => (
            <li key={l.id}>
              <LabelChip name={l.name} color={l.color} />
            </li>
          ))}
        </ul>
      )}
      {(c.type === "ISSUE" || c.type === "PULL_REQUEST") && c.milestone && <p className="muted small">Milestone: {c.milestone.title} (change it on the issue page)</p>}
      {projectPublic && !redacted && <VisibilityWarning visibility="PUBLIC" repository={project.title} action="Changes to this item" />}

      {c.type === "DRAFT_ISSUE" && (
        <section aria-label="Draft text">
          <DraftEditor
            key={`${c.title}\u0000${c.body}`}
            title={c.title}
            body={c.body}
            projectPublic={projectPublic}
            projectTitle={project.title}
            onSave={async (input) => {
              if (input.title !== undefined) onTitlePending(item.id, input.title);
              const failed = await ops.run("Draft saved", () => api.updateDraft(project.id, item.id, input, projectPublic ? "PUBLIC" : undefined));
              onTitlePending(item.id, null);
              return failed;
            }}
          />
        </section>
      )}

      {!redacted && project.status && (
        <div className="pj-field">
          <label htmlFor={statusId} className="field-label">
            Status
          </label>
          <CommitSelect
            id={statusId}
            value={item.status?.id ?? ""}
            onCommit={(optionId) => {
              const option = project.status!.options.find((o) => o.id === optionId);
              return ops.run(
                option ? `Status set to ${option.name}` : "Status cleared",
                () => (optionId ? api.setStatus(project.id, item.id, project.status!.id, optionId) : api.clearField(project.id, item.id, project.status!.id)),
              );
            }}
          >
            <option value="">No status</option>
            {project.status.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </CommitSelect>
        </div>
      )}

      {!redacted &&
        editableFields(project).map((field) => (
          <FieldEditor
            key={field.id}
            field={field}
            current={valueOf(item, field.id)}
            onChange={(change) =>
              change.kind === "clear"
                ? ops.run(`${field.name} cleared`, () => api.clearField(project.id, item.id, field.id))
                : ops.run(`${field.name} saved`, () => api.setField(project.id, item.id, field.id, change.value))
            }
          />
        ))}

      {!redacted && (
        <div className="pj-field">
          <AssigneePicker
            label="Assignees"
            value={assignees}
            onChange={(next) => void saveAssignees(next)}
            search={assigneeSearch(c, owner)}
          />
          {assigneeError && (
            <p className="error small" role="alert">
              {assigneeError}
            </p>
          )}
        </div>
      )}

      <div className="pj-item-actions">
        {!redacted && (
          <button type="button" className="button" onClick={() => void ops.run(`Assigned you to "${itemTitle(item)}"`, () => withPublicConfirm((confirm) => api.assignMe(project.id, item.id, confirm)))}>
            Assign to me
          </button>
        )}
        {c.type === "DRAFT_ISSUE" && (
          <button type="button" className="button" onClick={() => onPromote(item.id)}>
            Promote to issue…
          </button>
        )}
        {item.isArchived ? (
          <button type="button" className="button" onClick={() => void ops.run(`Restored "${itemTitle(item)}"`, () => api.unarchiveItem(project.id, item.id))}>
            Unarchive
          </button>
        ) : (
          <button
            type="button"
            className="button"
            onClick={async () => {
              const failed = await ops.run(`Archived "${itemTitle(item)}"`, () => api.archiveItem(project.id, item.id));
              if (failed === null) onClose();
            }}
          >
            Archive
          </button>
        )}
        <button type="button" className="button danger" onClick={() => onRemove(item.id)}>
          Remove from project…
        </button>
      </div>
    </div>
  );
}
