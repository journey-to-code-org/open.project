import type { FieldValue, ProjectField } from "@open-project/core";
import { useEffect, useId, useState } from "react";
import { CommitSelect } from "../../components/CommitSelect";
import { buildFieldChange, type FieldChange } from "./view-model";

export interface FieldEditorProps {
  field: ProjectField;
  current: FieldValue | null;
  disabled?: boolean;
  /** Resolves null when the write succeeded, or the error. An "unchanged" or "invalid" change is never passed. */
  onChange: (change: Exclude<FieldChange, { kind: "unchanged" } | { kind: "invalid" }>) => Promise<string | null>;
}

/**
 * One editor per field type. Selects write the chosen option (a pointer pick at once, arrow keys only the
 * final option after a pause, Enter or blur; see CommitSelect); text, number and date write on Save or
 * Enter, so typing does not send a request per keystroke. Every editor has a "No value" choice or an empty
 * state that clears the field through the DELETE route.
 */
export function FieldEditor(props: FieldEditorProps) {
  switch (props.field.dataType) {
    case "SINGLE_SELECT":
    case "ITERATION":
      return <SelectEditor {...props} />;
    case "MULTI_SELECT":
      return <MultiSelectEditor {...props} />;
    case "TEXT":
    case "NUMBER":
    case "DATE":
      return <InputEditor {...props} />;
    default:
      return null;
  }
}

function useSubmit(props: FieldEditorProps) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (raw: string | string[]): Promise<boolean> => {
    const change = buildFieldChange(props.field, raw, props.current);
    if (change.kind === "invalid") {
      setError(change.message);
      return false;
    }
    setError(null);
    if (change.kind === "unchanged") return true;
    setBusy(true);
    const failed = await props.onChange(change);
    setBusy(false);
    if (failed !== null) setError(failed);
    return failed === null;
  };
  return { error, busy, submit };
}

function FieldError({ id, error }: { id: string; error: string | null }) {
  if (!error) return null;
  return (
    <p id={id} className="error small" role="alert">
      {error}
    </p>
  );
}

function SelectEditor(props: FieldEditorProps) {
  const { field, current, disabled } = props;
  const id = useId();
  const errorId = useId();
  const { error, busy, submit } = useSubmit(props);
  const value = typeof current?.value === "string" ? current.value : "";
  const choices =
    field.dataType === "ITERATION"
      ? (field.iterations ?? []).map((it) => ({ id: it.id, name: `${it.title} (${it.startDate})${it.completed ? ", completed" : ""}` }))
      : (field.options ?? []);
  return (
    <div className="pj-field">
      <label htmlFor={id} className="field-label">
        {field.name}
      </label>
      {/* Not disabled while its own write runs, so keyboard focus stays on it. */}
      <CommitSelect id={id} value={value} disabled={disabled} aria-busy={busy} aria-describedby={error ? errorId : undefined} onCommit={submit}>
        <option value="">No value</option>
        {choices.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </CommitSelect>
      <FieldError id={errorId} error={error} />
    </div>
  );
}

function MultiSelectEditor(props: FieldEditorProps) {
  const { field, current, disabled } = props;
  const errorId = useId();
  const initial = current?.optionIds ?? [];
  const [selected, setSelected] = useState<string[]>(initial);
  const { error, busy, submit } = useSubmit(props);
  const key = initial.join(",");

  // A re-read from GitHub replaces the local selection.
  useEffect(() => setSelected(current?.optionIds ?? []), [key]);

  return (
    <form
      className="pj-field"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(selected);
      }}
    >
      <fieldset className="pj-multi" disabled={disabled || busy} aria-describedby={error ? errorId : undefined}>
        <legend className="field-label">{field.name}</legend>
        {(field.options ?? []).map((o) => (
          <label key={o.id} className="pj-check">
            <input
              type="checkbox"
              checked={selected.includes(o.id)}
              onChange={(event) => setSelected((now) => (event.target.checked ? [...now, o.id] : now.filter((x) => x !== o.id)))}
            />
            {o.name}
          </label>
        ))}
        <div className="pj-field-actions">
          <button type="submit" className="button">
            Save {field.name}
          </button>
          {initial.length > 0 && (
            <button type="button" className="link" aria-label={`Clear ${field.name}`} onClick={() => void submit([])}>
              Clear
            </button>
          )}
        </div>
      </fieldset>
      <FieldError id={errorId} error={error} />
    </form>
  );
}

function InputEditor(props: FieldEditorProps) {
  const { field, current, disabled } = props;
  const id = useId();
  const errorId = useId();
  const initial = current?.value === null || current?.value === undefined ? "" : String(current.value).slice(0, field.dataType === "DATE" ? 10 : undefined);
  const [text, setText] = useState(initial);
  const { error, busy, submit } = useSubmit(props);

  // A re-read from GitHub replaces what is in the box.
  useEffect(() => setText(initial), [initial]);

  const type = field.dataType === "NUMBER" ? "number" : field.dataType === "DATE" ? "date" : "text";
  return (
    <form
      className="pj-field"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(text);
      }}
    >
      <label htmlFor={id} className="field-label">
        {field.name}
      </label>
      <div className="inline-form">
        <input
          id={id}
          type={type}
          step={field.dataType === "NUMBER" ? "any" : undefined}
          value={text}
          disabled={disabled || busy}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setText(event.target.value)}
        />
        <button type="submit" className="button" disabled={disabled || busy} aria-label={`Save ${field.name}`}>
          Save
        </button>
        {initial !== "" && (
          <button type="button" className="link" disabled={disabled || busy} aria-label={`Clear ${field.name}`} onClick={() => void submit("")}>
            Clear
          </button>
        )}
      </div>
      <FieldError id={errorId} error={error} />
    </form>
  );
}
