import { useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../../api/pulls";
import type { MergeMethod, PullGateFacts, PullView } from "../../api/pulls";
import { Dialog } from "../../components/Dialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, canConfirmVisibility, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { GateList } from "./GateList";
import {
  MERGE_METHOD_TEXT,
  NO_METHOD_MESSAGE,
  canMerge,
  defaultMergeMethod,
  errorText,
  headMoved,
  headMovedNotice,
  mergeGateResult,
  requiresTypedVersion,
} from "./view-model";

export interface MergeDialogProps {
  open: boolean;
  owner: string;
  repo: string;
  pull: PullView;
  /** From GET .../gates; null when the repository has no REPO_GATES entry. */
  facts: PullGateFacts | null;
  onClose: () => void;
  onMerged: (mergedAt: string | null) => void;
}

/**
 * Merge with every gate from evaluateGates in view. Only the methods the repository allows are offered, the
 * merge button stays disabled until every gate passes, and a merge into main needs the version typed out.
 * The server evaluates the gates again and sends expectedHeadOid, so a head that moved is refused (409).
 */
export function MergeDialog({ open, owner, repo, pull, facts, onClose, onMerged }: MergeDialogProps) {
  const ids = { method: useId(), version: useId() };
  const release = requiresTypedVersion(facts);
  const allowed = pull.allowedMergeMethods;
  const [method, setMethod] = useState<MergeMethod | null>(() => defaultMergeMethod(allowed, release));
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The head shown when the dialog opened. The merge sends it, not the live pull.headOid, so a push while the
  // dialog is open is refused by the server (409) or stopped here until the person takes the new head.
  const [seenHead, setSeenHead] = useState<string | null>(pull.headOid);
  const moved = headMoved(seenHead, pull.headOid);
  const movedNotice = headMovedNotice(seenHead, pull.headOid);

  // Each opening starts from the repository's default method, an empty version field and the current head.
  useEffect(() => {
    if (!open) return;
    setMethod(defaultMergeMethod(allowed, release));
    setTyped("");
    setError(null);
    setSeenHead(pull.headOid);
  }, [open]);

  const result = mergeGateResult(facts, method, typed);
  const enabled = canMerge(result, canConfirmVisibility(pull.visibility), busy) && seenHead !== null && !moved && method !== null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!enabled || method === null || seenHead === null) return;
    setBusy(true);
    setError(null);
    try {
      const merged = await api.mergePull(owner, repo, pull.number, {
        method,
        expectedHeadOid: seenHead,
        ...(release ? { confirm: typed } : {}),
        visibilityConfirm: visibilityConfirmFor(pull.visibility),
      });
      onMerged(merged.mergedAt);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      title={`Merge #${pull.number} into ${pull.baseRef}`}
      description="Every gate must pass. The server checks them again, as you, before GitHub merges."
      onClose={onClose}
      busy={busy}
    >
      <form className="merge-form stack" onSubmit={submit}>
        <fieldset className="radio-group">
          <legend>Merge method</legend>
          {allowed.length === 0 && <p className="error">{NO_METHOD_MESSAGE}</p>}
          {allowed.map((option) => (
            <label key={option} className="radio">
              <input
                type="radio"
                name={ids.method}
                value={option}
                checked={method === option}
                disabled={busy}
                onChange={() => setMethod(option)}
              />
              {MERGE_METHOD_TEXT[option]}
            </label>
          ))}
        </fieldset>
        {release && method !== null && method !== "MERGE" && (
          <p className="muted">A release usually uses a merge commit, so staging and main keep one history.</p>
        )}

        {release && facts && (
          <label htmlFor={ids.version} className="field">
            {facts.headVersion ? (
              <span>
                Type <code>{facts.headVersion}</code> to release that version to {facts.config.mainBranch}
              </span>
            ) : (
              <span>The version in {facts.config.versionFile ?? "the version file"} could not be read at the head commit.</span>
            )}
            <input
              id={ids.version}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={busy || !facts.headVersion}
            />
          </label>
        )}

        {movedNotice && (
          <div className="banner warn" role="alert">
            <p>{movedNotice} The gates below are for the new head.</p>
            <button type="button" className="button" onClick={() => setSeenHead(pull.headOid)} disabled={busy}>
              Merge the new head instead
            </button>
          </div>
        )}
        <GateList gates={result.gates} label="Merge gates" />
        <VisibilityWarning visibility={pull.visibility} repository={`${owner}/${repo}`} action="This merge" />
        {error && <p className="error">{error}</p>}
        <LiveRegion message={error} tone="alert" />
        <LiveRegion message={busy ? "Merging…" : null} />

        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={!enabled}>
            {busy ? "Merging…" : `Merge into ${pull.baseRef}`}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
