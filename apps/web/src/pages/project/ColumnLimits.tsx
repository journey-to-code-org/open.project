import type { Project } from "@open-project/core";
import { useEffect, useId, useState, useRef } from "react";
import * as api from "../../api";
import type { ColumnLimitView } from "../../api/projects";
import { LiveRegion } from "../../components/LiveRegion";
import { selectFields } from "./view-model";

/** The limit set for one column, or 0 for none. */
export function limitFor(limits: ColumnLimitView[], fieldId: string | null, optionId: string | null): number {
  if (!fieldId || !optionId) return 0;
  return limits.find((l) => l.fieldId === fieldId && l.optionId === optionId)?.limit ?? 0;
}

/** The changes a save sends: each option whose limit differs from the stored one (0 removes). */
export function limitChanges(stored: ColumnLimitView[], fieldId: string, drafts: Record<string, string>): { optionId: string; limit: number }[] {
  const out: { optionId: string; limit: number }[] = [];
  for (const [optionId, text] of Object.entries(drafts)) {
    const next = text.trim() === "" ? 0 : Number(text);
    if (next !== limitFor(stored, fieldId, optionId)) out.push({ optionId, limit: next });
  }
  return out;
}

/** A draft that is blank or a whole number from 1 to 999. */
export function validLimit(text: string): boolean {
  if (text.trim() === "") return true;
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 999;
}

/**
 * Settings panel: a work-in-progress limit for each column of each single-select field (Status first). The board
 * shows the limit in the column's heading and marks a column that is over it. GitHub Projects has no limits, so
 * open.project keeps them; setting one needs write access to the project.
 */
export function ColumnLimits({ project }: { project: Project }) {
  const headingId = useId();
  const [stored, setStored] = useState<ColumnLimitView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const fields = selectFields(project);
  const statusField = project.status ? project.fields.find((f) => f.id === project.status!.id) : undefined;
  const all = statusField ? [statusField, ...fields.filter((f) => f.id !== statusField.id)] : fields;

  useEffect(() => {
    let alive = true;
    api.columnLimits(project.id).then(
      (r) => alive && setStored(r.limits),
      (err: Error) => alive && setError(err.message),
    );
    return () => {
      alive = false;
    };
  }, [project.id]);

  return (
    <section className="pj-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>Column limits</h2>
      <p className="muted">
        A work-in-progress limit for a board column. The column shows its limit, and turns red when it holds more than that. Leave a box empty for no limit.
        GitHub Projects has no limits, so open.project keeps them for this project; anyone who can edit the project can change them.
      </p>
      {error && <p className="error">{error}</p>}
      <LiveRegion message={error} tone="alert" />
      <LiveRegion message={status} />
      {stored === null && !error && <p className="muted">Loading limits…</p>}
      {stored !== null && all.length === 0 && <p className="muted">This project has no single-select field to make columns from.</p>}
      {stored !== null &&
        all.map((field) => (
          <FieldLimits
            key={field.id}
            projectId={project.id}
            field={{ id: field.id, name: field.name, options: field.options ?? [] }}
            stored={stored}
            onSaved={(next, message) => {
              setStored(next);
              setError(null);
              setStatus(message);
            }}
            onError={(message) => {
              setStatus(null);
              setError(message);
            }}
          />
        ))}
    </section>
  );
}

function FieldLimits({
  projectId,
  field,
  stored,
  onSaved,
  onError,
}: {
  projectId: string;
  field: { id: string; name: string; options: { id: string; name: string }[] };
  stored: ColumnLimitView[];
  onSaved: (next: ColumnLimitView[], message: string) => void;
  onError: (message: string) => void;
}) {
  const base = useId();
  const initial = () => Object.fromEntries(field.options.map((o) => [o.id, String(limitFor(stored, field.id, o.id) || "")]));
  const [drafts, setDrafts] = useState<Record<string, string>>(initial);
  const [busy, setBusy] = useState(false);
  // The boxes follow the stored limits when those change (after a save). Not on the first render: the drafts
  // already start from them, and resetting then could wipe out a number typed straight away.
  const shown = useRef(stored);
  useEffect(() => {
    if (shown.current === stored) return;
    shown.current = stored;
    setDrafts(initial());
  }, [stored, field.id]);

  const invalid = Object.values(drafts).some((t) => !validLimit(t));
  const changes = invalid ? [] : limitChanges(stored, field.id, drafts);

  return (
    <form
      className="pj-limits"
      aria-label={`Column limits for ${field.name}`}
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || invalid || changes.length === 0) return;
        setBusy(true);
        try {
          for (const c of changes) await api.setColumnLimit(projectId, field.id, c.optionId, c.limit);
          const next = [...stored.filter((l) => l.fieldId !== field.id || !changes.some((c) => c.optionId === l.optionId))];
          for (const c of changes) if (c.limit > 0) next.push({ fieldId: field.id, optionId: c.optionId, limit: c.limit });
          onSaved(next, `Column limits for ${field.name} saved.`);
        } catch (err) {
          onError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset className="pj-options">
        <legend>{field.name}</legend>
        {field.options.map((o) => {
          const id = `${base}-${o.id}`;
          const bad = !validLimit(drafts[o.id] ?? "");
          return (
            <div key={o.id} className="pj-limit-row">
              <label htmlFor={id}>{o.name}</label>
              <input
                id={id}
                type="number"
                inputMode="numeric"
                min={1}
                max={999}
                step={1}
                placeholder="No limit"
                value={drafts[o.id] ?? ""}
                aria-invalid={bad || undefined}
                aria-describedby={bad ? `${id}-error` : undefined}
                disabled={busy}
                onChange={(event) => setDrafts((d) => ({ ...d, [o.id]: event.target.value }))}
              />
              {bad && (
                <span id={`${id}-error`} className="error small">
                  A whole number from 1 to 999, or empty
                </span>
              )}
            </div>
          );
        })}
      </fieldset>
      <div className="pj-field-actions">
        <button type="submit" className="button primary" disabled={busy || invalid || changes.length === 0}>
          {busy ? "Saving…" : `Save ${field.name} limits`}
        </button>
      </div>
    </form>
  );
}
