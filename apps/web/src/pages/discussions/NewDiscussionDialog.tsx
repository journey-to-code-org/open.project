import type { Category, DiscussionSummary, RepoInfo } from "@open-project/core";
import { useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../../api";
import { Dialog } from "../../components/Dialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, canConfirmVisibility, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { errorText } from "./view-model";

export interface NewDiscussionDialogProps {
  open: boolean;
  owner: string;
  repo: string;
  categories: Category[];
  visibility: RepoInfo["visibility"] | null;
  onClose: () => void;
  onCreated: (created: DiscussionSummary) => void;
}

/** Start a discussion: category, title and body. VisibilityWarning comes before the submit button (section 3.7). */
export function NewDiscussionDialog({ open, owner, repo, categories, visibility, onClose, onCreated }: NewDiscussionDialogProps) {
  const ids = { category: useId(), title: useId(), body: useId() };
  const [categoryId, setCategoryId] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCategoryId(categories[0]?.id ?? "");
    setTitle("");
    setBody("");
    setError(null);
  }, [open, categories]);

  const ready = categoryId !== "" && title.trim() !== "" && body.trim() !== "" && canConfirmVisibility(visibility);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.createDiscussion(owner, repo, {
        categoryId,
        title: title.trim(),
        body,
        visibilityConfirm: visibilityConfirmFor(visibility),
      });
      onCreated(created);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} title="New discussion" onClose={onClose}>
      <form className="discussion-form" onSubmit={submit}>
        <label className="field" htmlFor={ids.category}>
          <span className="field-label">Category</span>
          <select id={ids.category} value={categoryId} onChange={(e) => setCategoryId(e.target.value)} required>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.isAnswerable ? " (takes answers)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="field" htmlFor={ids.title}>
          <span className="field-label">Title</span>
          <input id={ids.title} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={256} required />
        </label>
        <label className="field" htmlFor={ids.body}>
          <span className="field-label">Body</span>
          <textarea id={ids.body} value={body} onChange={(e) => setBody(e.target.value)} maxLength={65536} rows={8} required />
        </label>
        <VisibilityWarning visibility={visibility} repository={`${owner}/${repo}`} action="This discussion" />
        {error && <p className="error">{error}</p>}
        <LiveRegion message={error} tone="alert" />
        <LiveRegion message={busy ? "Posting the discussion…" : null} />
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={!ready || busy}>
            {busy ? "Posting…" : visibility === "PUBLIC" ? "Post publicly" : "Start discussion"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
