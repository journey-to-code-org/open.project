import type { Label } from "@open-project/core";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../../api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LabelChip } from "../../components/LabelChip";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { useLiveInvalidation } from "../../live";
import { errorText, Notice, type RepoProps } from "./shared";
import { invalidates, normaliseLabelColor, publicWriteDecision, writesAllowed } from "./view-model";

/**
 * Labels (WP-WEB-REPO): create, rename and recolour, delete behind ConfirmDialog. Labels are repository
 * scoped (D16). On a repository whose REPO_GATES entry denies label writes (potomac-hq, D24 and D40) the
 * list is read-only and no write control is shown; the server refuses those writes too.
 */
export function LabelsTab({ owner, repo, info }: RepoProps) {
  const [list, setList] = useState<Label[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Label | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const canWrite = writesAllowed(info.denyWrites, "labels");

  const load = useCallback(async () => {
    try {
      setList((await api.labels(owner, repo)).labels);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [owner, repo]);

  useEffect(() => {
    void load();
  }, [load]);

  useLiveInvalidation({ kind: "repo", owner, repo }, (m) => {
    if (invalidates(m.kind, "labels")) void load();
  });

  const done = async (message: string) => {
    setEditing(null);
    await load();
    setAnnounce(message);
  };

  return (
    <div className="labels-tab">
      <div className="tab-head">
        <h2>Labels</h2>
        {canWrite && !creating && (
          <button type="button" className="button primary" onClick={() => setCreating(true)}>
            New label
          </button>
        )}
      </div>
      {!canWrite && <Notice>Label changes are turned off for {info.nameWithOwner} by its release configuration. The list is read-only here.</Notice>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={announce} />
      {canWrite && creating && (
        <LabelForm
          owner={owner}
          repo={repo}
          info={info}
          label={null}
          onCancel={() => setCreating(false)}
          onDone={(name) => {
            setCreating(false);
            void done(`Label ${name} created`);
          }}
        />
      )}
      {list === null && !error && <p className="muted">Loading labels…</p>}
      {list && list.length === 0 && <p className="muted">No labels yet.</p>}
      {list && list.length > 0 && (
        <ul className="label-list">
          {list.map((l) => (
            <li key={l.id} className="label-row">
              {editing === l.id ? (
                <LabelForm
                  owner={owner}
                  repo={repo}
                  info={info}
                  label={l}
                  onCancel={() => setEditing(null)}
                  onDone={(name) => void done(`Label ${name} saved`)}
                />
              ) : (
                <>
                  <LabelChip name={l.name} color={l.color} />
                  <span className="muted label-desc">{l.description ?? ""}</span>
                  <code className="small">#{l.color}</code>
                  {canWrite && (
                    <span className="row-actions">
                      <button type="button" className="button" onClick={() => setEditing(l.id)} aria-label={`Edit label ${l.name}`}>
                        Edit
                      </button>
                      <button
                        type="button"
                        className="button danger"
                        onClick={() => {
                          setDeleteError(null);
                          setDeleting(l);
                        }}
                        aria-label={`Delete label ${l.name}`}
                      >
                        Delete
                      </button>
                    </span>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={deleting !== null}
        title={deleting ? `Delete label ${deleting.name}?` : "Delete label?"}
        description="The label is removed from every issue and pull request in this repository. This cannot be undone here."
        confirmLabel="Delete label"
        tone="danger"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          setDeleteBusy(true);
          setDeleteError(null);
          try {
            await api.deleteLabel(owner, repo, deleting.id);
            const name = deleting.name;
            setDeleting(null);
            await done(`Label ${name} deleted`);
          } catch (err) {
            setDeleteError(errorText(err));
          } finally {
            setDeleteBusy(false);
          }
        }}
      />
    </div>
  );
}

function LabelForm({
  owner,
  repo,
  info,
  label,
  onCancel,
  onDone,
}: RepoProps & { label: Label | null; onCancel?: () => void; onDone: (name: string) => void }) {
  const ids = { name: useId(), color: useId(), picker: useId(), description: useId(), hint: useId() };
  const [name, setName] = useState(label?.name ?? "");
  const [color, setColor] = useState(label?.color ?? "ededed");
  const [description, setDescription] = useState(label?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decision = publicWriteDecision(info.visibility);
  const hex = normaliseLabelColor(color);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !decision.canConfirm) return;
    if (!name.trim()) return setError("Give the label a name.");
    if (!hex) return setError("The colour must be six hex digits, such as d73a4a.");
    setBusy(true);
    setError(null);
    const confirm = decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {};
    try {
      if (label) {
        const patch = {
          ...(name.trim() !== label.name ? { name: name.trim() } : {}),
          ...(hex !== label.color.toLowerCase() ? { color: hex } : {}),
          ...(description !== (label.description ?? "") ? { description } : {}),
        };
        if (Object.keys(patch).length === 0) {
          onCancel?.();
          return;
        }
        await api.updateLabel(owner, repo, label.id, { ...patch, ...confirm });
      } else {
        await api.createLabel(owner, repo, { name: name.trim(), color: hex, ...(description ? { description } : {}), ...confirm });
        setName("");
        setDescription("");
      }
      onDone(name.trim());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="label-form" onSubmit={submit} aria-label={label ? `Edit label ${label.name}` : "New label"}>
      {!label && <h3>New label</h3>}
      <div className="label-form-fields">
        <div className="field">
          <label htmlFor={ids.name} className="field-label">
            Name
          </label>
          <input id={ids.name} value={name} maxLength={50} required autoFocus={!label} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={ids.color} className="field-label">
            Colour
          </label>
          <div className="inline-form">
            <input
              id={ids.color}
              value={color}
              maxLength={7}
              spellCheck={false}
              autoComplete="off"
              aria-describedby={ids.hint}
              aria-invalid={hex === null}
              onChange={(e) => setColor(e.target.value)}
            />
            <label htmlFor={ids.picker} className="sr-only">
              Pick a colour
            </label>
            <input id={ids.picker} type="color" className="color-picker" value={`#${hex ?? "ededed"}`} onChange={(e) => setColor(e.target.value.slice(1))} />
          </div>
          <span id={ids.hint} className="muted small">
            {hex ? "Preview: " : "Not a valid colour yet."}
            {hex && <LabelChip name={name.trim() || "label"} color={hex} />}
          </span>
        </div>
        <div className="field">
          <label htmlFor={ids.description} className="field-label">
            Description
          </label>
          <input id={ids.description} value={description} maxLength={100} onChange={(e) => setDescription(e.target.value)} />
        </div>
      </div>
      <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action={label ? "The label change" : "The new label"} />
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        {onCancel && (
          <button type="button" className="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
        <button type="submit" className="button primary" disabled={busy || !decision.canConfirm}>
          {busy ? "Saving…" : label ? "Save label" : "Create label"}
        </button>
      </div>
    </form>
  );
}
