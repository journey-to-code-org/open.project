import type { IssueSummary, Label, ProjectSummary, RepoInfo } from "@open-project/core";
import { useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../../api";
import type { DiscussionView } from "../../api/discussions";
import { Dialog } from "../../components/Dialog";
import { LabelChip } from "../../components/LabelChip";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, canConfirmVisibility, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { defaultConvertBody, errorText } from "./view-model";

export interface ConvertDialogProps {
  open: boolean;
  owner: string;
  repo: string;
  discussion: DiscussionView;
  visibility: RepoInfo["visibility"] | null;
  onClose: () => void;
  onConverted: (result: { issue: IssueSummary; existing: boolean }) => void;
}

/**
 * Convert to an issue in this repository (section 3.7, D13). The issue body is prefilled with the
 * discussion link; the server posts a comment on the discussion that links the issue and stores the pair.
 * The discussion stays open unless the person ticks the close box.
 */
export function ConvertDialog({ open, owner, repo, discussion, visibility, onClose, onConverted }: ConvertDialogProps) {
  const ids = { title: useId(), body: useId(), close: useId() };
  const [title, setTitle] = useState(discussion.title);
  const [body, setBody] = useState(defaultConvertBody(discussion));
  const [labels, setLabels] = useState<Label[] | null>(null);
  const [labelError, setLabelError] = useState<string | null>(null);
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [closeDiscussion, setCloseDiscussion] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(discussion.title);
    setBody(defaultConvertBody(discussion));
    setLabelIds([]);
    setProjectIds([]);
    setCloseDiscussion(false);
    setLabels(null);
    setLabelError(null);
    setError(null);
    let alive = true;
    // Labels and boards are optional: a failure to load them leaves the conversion available.
    Promise.resolve()
      .then(() => api.labels(owner, repo))
      .then(
        (r) => alive && setLabels(r.labels),
        (err: unknown) => {
          if (!alive) return;
          setLabels([]);
          setLabelError(errorText(err));
        },
      );
    Promise.resolve()
      .then(() => api.listProjects(owner))
      .then(
        (r) => alive && setProjects(r.projects.filter((p) => !p.closed)),
        () => alive && setProjects([]),
      );
    return () => {
      alive = false;
    };
    // Keyed on the id, so a live refresh of the same discussion does not reset what the person typed.
  }, [open, owner, repo, discussion.id]);

  const ready = title.trim() !== "" && canConfirmVisibility(visibility);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.convertDiscussion(owner, repo, discussion.number, {
        title: title.trim(),
        body,
        labelIds: labelIds.length > 0 ? labelIds : undefined,
        projectIds: projectIds.length > 0 ? projectIds : undefined,
        closeDiscussion,
        visibilityConfirm: visibilityConfirmFor(visibility),
      });
      onConverted({ issue: result.issue, existing: result.existing === true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));

  return (
    <Dialog
      open={open}
      title="Convert to issue"
      description={`Creates an issue in ${owner}/${repo} and comments on this discussion with a link to it.`}
      onClose={onClose}
    >
      <form className="discussion-form" onSubmit={submit}>
        <label className="field" htmlFor={ids.title}>
          <span className="field-label">Issue title</span>
          <input id={ids.title} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={256} required />
        </label>
        <label className="field" htmlFor={ids.body}>
          <span className="field-label">Issue body (keeps a link to the discussion)</span>
          <textarea id={ids.body} value={body} onChange={(e) => setBody(e.target.value)} maxLength={65536} rows={8} />
        </label>

        <fieldset className="choice-list">
          <legend className="field-label">Labels (optional)</legend>
          {labels === null && <p className="muted small">Loading labels…</p>}
          {labelError && <p className="muted small">Labels could not load: {labelError}</p>}
          {labels?.length === 0 && !labelError && <p className="muted small">This repository has no labels.</p>}
          {labels?.map((l) => (
            <label key={l.id} className="choice">
              <input type="checkbox" checked={labelIds.includes(l.id)} onChange={(e) => setLabelIds(toggle(labelIds, l.id, e.target.checked))} />
              <LabelChip name={l.name} color={l.color} />
            </label>
          ))}
        </fieldset>

        {projects && projects.length > 0 && (
          <fieldset className="choice-list">
            <legend className="field-label">Add to boards (optional)</legend>
            {projects.map((p) => (
              <label key={p.id} className="choice">
                <input
                  type="checkbox"
                  checked={projectIds.includes(p.id)}
                  disabled={!projectIds.includes(p.id) && projectIds.length >= 5}
                  onChange={(e) => setProjectIds(toggle(projectIds, p.id, e.target.checked))}
                />
                {p.title} <span className="muted">#{p.number}</span>
              </label>
            ))}
          </fieldset>
        )}

        <label className="choice" htmlFor={ids.close}>
          <input id={ids.close} type="checkbox" checked={closeDiscussion} onChange={(e) => setCloseDiscussion(e.target.checked)} />
          Close the discussion as resolved after converting
        </label>

        <VisibilityWarning visibility={visibility} repository={`${owner}/${repo}`} action="The new issue and the linking comment" />
        {error && <p className="error">{error}</p>}
        <LiveRegion message={error} tone="alert" />
        <LiveRegion message={busy ? "Converting…" : null} />
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={!ready || busy}>
            {busy ? "Converting…" : visibility === "PUBLIC" ? "Create public issue" : "Create issue"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
