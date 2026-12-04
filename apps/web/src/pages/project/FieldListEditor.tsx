import type { FieldForEdit, Project, ProjectField } from "@open-project/core";
import { useEffect, useId, useState } from "react";
import * as api from "../../api";
import { ApiError } from "../../api/client";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { buildIterationEdit, buildOptionEdit, iterationRows, nextIterationRow, optionRows, type IterationRow, type OptionRow } from "./field-lists";
import type { ProjectOps } from "./ops";

const OPTION_COLORS = ["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"] as const;

/**
 * Edits a select field's options (D21) or an iteration field's iterations (D47). The field is read fresh when the
 * editor opens. Anything removed is named in a confirmation first, because GitHub clears it on every item. A 409
 * means the field changed on GitHub meanwhile: the editor offers to load it again.
 */
export function FieldListEditor({ field, project, ops, kind, onClose }: { field: ProjectField; project: Project; ops: ProjectOps; kind: "options" | "iterations"; onClose: () => void }) {
  const [loaded, setLoaded] = useState<FieldForEdit | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [options, setOptions] = useState<OptionRow[]>([]);
  const [iterations, setIterations] = useState<IterationRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [confirming, setConfirming] = useState<string[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const headingId = useId();

  useEffect(() => {
    let alive = true;
    setLoaded(null);
    setLoadError(null);
    setStale(false);
    api.fieldForEdit(project.id, field.id).then(
      (f) => {
        if (!alive) return;
        setLoaded(f);
        setOptions(optionRows(f));
        setIterations(iterationRows(f));
      },
      (err: unknown) => alive && setLoadError(err instanceof Error ? err.message : "The field could not be read."),
    );
    return () => {
      alive = false;
    };
  }, [project.id, field.id, reloadKey]);

  const optionEdit = loaded && kind === "options" ? buildOptionEdit(loaded, options) : null;
  const iterationEdit = loaded && kind === "iterations" ? buildIterationEdit(loaded, iterations) : null;
  const built = optionEdit ?? iterationEdit;

  async function send() {
    if (!built || typeof built === "string") return;
    setBusy(true);
    setError(null);
    const done = kind === "options" ? `Options of ${field.name} saved` : `Iterations of ${field.name} saved`;
    let conflict = false;
    const failed = await ops.run(done, async () => {
      try {
        if (optionEdit && typeof optionEdit !== "string") await api.updateFieldOptions(project.id, field.id, optionEdit.request);
        if (iterationEdit && typeof iterationEdit !== "string") await api.updateFieldIterations(project.id, field.id, iterationEdit.request);
      } catch (err) {
        conflict = err instanceof ApiError && err.status === 409;
        throw err;
      }
    });
    setBusy(false);
    setConfirming(null);
    if (failed === null) onClose();
    else {
      setError(failed);
      setStale(conflict);
    }
  }

  const today = new Date().toISOString().slice(0, 10);

  return (
    <section className="pj-list-editor" aria-labelledby={headingId}>
      <h4 id={headingId}>
        {kind === "options" ? "Options" : "Iterations"} of {field.name}
      </h4>
      {loadError && <p className="error">{loadError}</p>}
      {!loaded && !loadError && <p className="muted">Reading the field from GitHub…</p>}
      {loaded && kind === "options" && (
        <fieldset className="pj-options" disabled={busy}>
          <legend className="sr-only">Options</legend>
          {options.map((o, index) => (
            <div key={o.id ?? `new-${index}`} className={`inline-form${o.removed ? " pj-removed" : ""}`}>
              <label className="sr-only" htmlFor={`${headingId}-n-${index}`}>
                Option {index + 1} name
              </label>
              <input
                id={`${headingId}-n-${index}`}
                value={o.name}
                maxLength={50}
                disabled={o.removed}
                placeholder="Option name"
                onChange={(e) => setOptions((all) => all.map((x, i) => (i === index ? { ...x, name: e.target.value } : x)))}
              />
              <label className="sr-only" htmlFor={`${headingId}-c-${index}`}>
                Option {index + 1} colour
              </label>
              <select
                id={`${headingId}-c-${index}`}
                value={o.color}
                disabled={o.removed}
                onChange={(e) => setOptions((all) => all.map((x, i) => (i === index ? { ...x, color: e.target.value } : x)))}
              >
                {OPTION_COLORS.map((c) => (
                  <option key={c} value={c}>
                    {c.charAt(0) + c.slice(1).toLowerCase()}
                  </option>
                ))}
              </select>
              <label className="sr-only" htmlFor={`${headingId}-d-${index}`}>
                Option {index + 1} description
              </label>
              <input
                id={`${headingId}-d-${index}`}
                value={o.description}
                maxLength={100}
                disabled={o.removed}
                placeholder="Description (optional)"
                onChange={(e) => setOptions((all) => all.map((x, i) => (i === index ? { ...x, description: e.target.value } : x)))}
              />
              <RemoveToggle
                label={o.name || `option ${index + 1}`}
                removed={o.removed}
                isNew={o.id === null}
                onToggle={() => setOptions((all) => (o.id === null ? all.filter((_, i) => i !== index) : all.map((x, i) => (i === index ? { ...x, removed: !x.removed } : x))))}
              />
            </div>
          ))}
          <button type="button" className="button" onClick={() => setOptions((all) => [...all, { id: null, name: "", color: "GRAY", description: "", removed: false }])}>
            Add option
          </button>
        </fieldset>
      )}
      {loaded && kind === "iterations" && (
        <fieldset className="pj-options" disabled={busy}>
          <legend className="sr-only">Iterations</legend>
          {(loaded.iterations ?? []).filter((i) => i.completed).length > 0 && (
            <p className="muted small">
              Completed:{" "}
              {(loaded.iterations ?? [])
                .filter((i) => i.completed)
                .map((i) => i.title)
                .join(", ")}
              . Completed iterations are kept as they are.
            </p>
          )}
          {iterations.map((it, index) => (
            <div key={it.id ?? `new-${index}`} className={`inline-form${it.removed ? " pj-removed" : ""}`}>
              <label className="sr-only" htmlFor={`${headingId}-t-${index}`}>
                Iteration {index + 1} title
              </label>
              <input
                id={`${headingId}-t-${index}`}
                value={it.title}
                maxLength={100}
                disabled={it.removed}
                onChange={(e) => setIterations((all) => all.map((x, i) => (i === index ? { ...x, title: e.target.value } : x)))}
              />
              <label className="sr-only" htmlFor={`${headingId}-s-${index}`}>
                Iteration {index + 1} start date
              </label>
              <input
                id={`${headingId}-s-${index}`}
                type="date"
                value={it.startDate}
                disabled={it.removed}
                onChange={(e) => setIterations((all) => all.map((x, i) => (i === index ? { ...x, startDate: e.target.value } : x)))}
              />
              <label className="sr-only" htmlFor={`${headingId}-l-${index}`}>
                Iteration {index + 1} length in days
              </label>
              <input
                id={`${headingId}-l-${index}`}
                type="number"
                min={1}
                max={90}
                value={it.duration}
                disabled={it.removed}
                onChange={(e) => setIterations((all) => all.map((x, i) => (i === index ? { ...x, duration: e.target.value } : x)))}
              />
              <RemoveToggle
                label={it.title || `iteration ${index + 1}`}
                removed={it.removed}
                isNew={it.id === null}
                onToggle={() => setIterations((all) => (it.id === null ? all.filter((_, i) => i !== index) : all.map((x, i) => (i === index ? { ...x, removed: !x.removed } : x))))}
              />
            </div>
          ))}
          <button type="button" className="button" onClick={() => setIterations((all) => [...all, nextIterationRow(loaded, all, today)])}>
            Add next iteration
          </button>
        </fieldset>
      )}
      {typeof built === "string" && <p className="muted small">{built}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
          {stale && (
            <>
              {" "}
              <button type="button" className="link" onClick={() => setReloadKey((k) => k + 1)}>
                Load the field again
              </button>
            </>
          )}
        </p>
      )}
      <div className="button-row">
        <button
          type="button"
          className="button primary"
          disabled={busy || !built || typeof built === "string"}
          onClick={() => {
            if (!built || typeof built === "string") return;
            if (built.removedNames.length > 0) setConfirming(built.removedNames);
            else void send();
          }}
        >
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className="button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
      <ConfirmDialog
        open={confirming !== null}
        title={kind === "options" ? "Remove options?" : "Remove iterations?"}
        description={
          <>
            {confirming?.join(", ")} will be removed from <b>{field.name}</b>, and cleared on every item that uses {confirming && confirming.length > 1 ? "them" : "it"}. This cannot be
            undone.
          </>
        }
        confirmLabel="Remove and save"
        tone="danger"
        busy={busy}
        error={null}
        onCancel={() => setConfirming(null)}
        onConfirm={send}
      />
    </section>
  );
}

function RemoveToggle({ label, removed, isNew, onToggle }: { label: string; removed: boolean; isNew: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="button" aria-pressed={isNew ? undefined : removed} aria-label={`${removed ? "Keep" : "Remove"} ${label}`} onClick={onToggle}>
      {removed ? "Keep" : "Remove"}
    </button>
  );
}
