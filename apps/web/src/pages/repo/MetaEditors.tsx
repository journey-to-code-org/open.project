import type { Label, MilestoneInfo } from "@open-project/core";
import { useEffect, useId, useState } from "react";
import { LabelChip } from "../../components/LabelChip";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { errorText } from "./shared";
import { idSetKey, publicWriteDecision, sameIdSet, toggleId, type Visibility } from "./view-model";
import "./repo.css";

/**
 * Label and milestone editors, shared by the issue page and the pull request page (D46). The thing being edited
 * only needs its current labels and milestone; the page passes `save`, which sends the change to its own route.
 */

export interface MetaPatch {
  labelIds?: string[];
  milestoneId?: string | null;
  visibilityConfirm?: "PUBLIC";
}

export interface MetaEditorProps {
  visibility: Visibility;
  /** owner/name, for the public-repository warning. */
  repository: string;
  current: { labels: Label[]; milestone: { number: number; title: string } | null };
  /** The repository's labels and open milestones. */
  labels: Label[];
  milestones: MilestoneInfo[];
  metaError: string | null;
  save: (patch: MetaPatch) => Promise<void>;
  /** Re-reads after a write, and announces `message`. */
  refresh: (message: string) => Promise<void> | void;
}

export function useWriteButton(visibility: Visibility) {
  const decision = publicWriteDecision(visibility);
  return { decision, disabled: !decision.canConfirm };
}

export function FormError({ error }: { error: string | null }) {
  return error ? (
    <p className="error" role="alert">
      {error}
    </p>
  ) : null;
}

export function LabelsEditor({ visibility, repository, current, labels, metaError: loadError, save, refresh }: MetaEditorProps) {
  const currentIds = current.labels.map((l) => l.id);
  const [chosen, setChosen] = useState<string[]>(currentIds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { decision, disabled } = useWriteButton(visibility);
  const changed = !sameIdSet(chosen, currentIds);
  // Reset only when GitHub's label set changes, not on every re-read, so unsaved ticks survive a refresh.
  const serverKey = idSetKey(currentIds);
  useEffect(() => setChosen(current.labels.map((l) => l.id)), [serverKey]);

  return (
    <form
      className="side-section"
      aria-label="Labels"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || disabled || !changed) return;
        setBusy(true);
        setError(null);
        try {
          // The list replaces the label set.
          await save({ labelIds: chosen, ...(decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {}) });
          await refresh("Labels saved");
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset className="label-options">
        <legend>Labels</legend>
        {loadError && <p className="error">{loadError}</p>}
        {labels.length === 0 && !loadError && <p className="muted">This repository has no labels.</p>}
        {labels.map((l) => (
          <label key={l.id} className="check">
            <input type="checkbox" checked={chosen.includes(l.id)} onChange={() => setChosen((ids) => toggleId(ids, l.id))} />
            <LabelChip name={l.name} color={l.color} />
          </label>
        ))}
      </fieldset>
      {changed && <VisibilityWarning visibility={visibility} repository={repository} action="The label change" />}
      <FormError error={error} />
      <button type="submit" className="button" disabled={busy || disabled || !changed}>
        {busy ? "Saving…" : "Save labels"}
      </button>
    </form>
  );
}

export function MilestoneEditor({ visibility, repository, current, milestones, save, refresh }: MetaEditorProps) {
  const currentNumber = current.milestone?.number ?? null;
  const currentId = milestones.find((m) => m.number === currentNumber)?.id ?? (currentNumber === null ? "" : `#${currentNumber}`);
  const [chosen, setChosen] = useState<string>(currentId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectId = useId();
  const { decision, disabled } = useWriteButton(visibility);
  useEffect(() => setChosen(currentId), [currentId]);
  const changed = chosen !== currentId;

  return (
    <form
      className="side-section"
      aria-label="Milestone"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || disabled || !changed || chosen.startsWith("#")) return;
        setBusy(true);
        setError(null);
        try {
          await save({
            milestoneId: chosen === "" ? null : chosen,
            ...(decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {}),
          });
          await refresh(chosen === "" ? "Milestone removed" : "Milestone saved");
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label htmlFor={selectId} className="side-label">
        Milestone
      </label>
      <select id={selectId} value={chosen} onChange={(e) => setChosen(e.target.value)}>
        <option value="">No milestone</option>
        {currentId.startsWith("#") && current.milestone && <option value={currentId}>{current.milestone.title} (closed)</option>}
        {milestones.map((m) => (
          <option key={m.id} value={m.id}>
            {m.title}
          </option>
        ))}
      </select>
      {changed && <VisibilityWarning visibility={visibility} repository={repository} action="The milestone change" />}
      <FormError error={error} />
      <button type="submit" className="button" disabled={busy || disabled || !changed}>
        {busy ? "Saving…" : "Save milestone"}
      </button>
    </form>
  );
}
