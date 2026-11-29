import { useId, useState } from "react";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { saveDraftText } from "./view-model";

export interface DraftEditorProps {
  title: string;
  body: string;
  /** True when the project is known to be public (D48). */
  projectPublic: boolean;
  projectTitle: string;
  /** Resolves null on success, or the error. On failure the editor keeps what was typed so it can be retried. */
  onSave: (input: { title?: string; body?: string }) => Promise<string | null>;
}

/** Edits a draft's title and body (updateDraft). Only changed parts are sent. */
export function DraftEditor({ title, body, projectPublic, projectTitle, onSave }: DraftEditorProps) {
  const titleId = useId();
  const bodyId = useId();
  const [nextTitle, setNextTitle] = useState(title);
  const [nextBody, setNextBody] = useState(body);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const changed = nextTitle !== title || nextBody !== body;
  return (
    <form
      className="pj-draft-editor"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setNote(null);
        const outcome = await saveDraftText({ title: nextTitle, body: nextBody }, { title, body }, onSave);
        setBusy(false);
        // A failed save keeps the typed text; the card and the board still show what GitHub has.
        if (outcome.kind === "invalid" || outcome.kind === "failed") setNote(outcome.note);
      }}
    >
      {projectPublic && <VisibilityWarning visibility="PUBLIC" repository={projectTitle} action="This draft" />}
      <label htmlFor={titleId} className="field-label">
        Draft title
      </label>
      <input id={titleId} value={nextTitle} maxLength={256} disabled={busy} onChange={(event) => setNextTitle(event.target.value)} />
      <label htmlFor={bodyId} className="field-label">
        Draft body
      </label>
      <textarea id={bodyId} rows={5} value={nextBody} maxLength={65536} disabled={busy} onChange={(event) => setNextBody(event.target.value)} />
      {note && (
        <p className="error small" role="alert">
          {note}
        </p>
      )}
      <div className="dialog-actions">
        {changed && (
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() => {
              setNextTitle(title);
              setNextBody(body);
              setNote(null);
            }}
          >
            Discard changes
          </button>
        )}
        <button type="submit" className="button primary" disabled={busy || !changed}>
          {busy ? "Saving…" : "Save draft"}
        </button>
      </div>
    </form>
  );
}
