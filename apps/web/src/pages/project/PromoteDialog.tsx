import type { RepoInfo } from "@open-project/core";
import { useEffect, useId, useState } from "react";
import * as api from "../../api";
import { Dialog } from "../../components/Dialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { promoteTarget, repoWriteWarning } from "./view-model";

export interface PromoteDialogProps {
  open: boolean;
  owner: string;
  draft: { title: string; body: string };
  /** Resolves null on success, so the dialog closes, or the error to show. */
  onPromote: (repo: string, visibilityConfirm: "PUBLIC" | undefined) => Promise<string | null>;
  onClose: () => void;
}

const WRITE = new Set(["WRITE", "MAINTAIN", "ADMIN", "TRIAGE"]);

/**
 * Turns a draft into an issue. The repository comes from the owner's repositories (at most the first 100),
 * or is typed as owner/name, which is always offered so any repository can be chosen. The draft's title and body become the issue, so a PUBLIC repository shows the text with the public
 * warning, and confirm stays disabled until the visibility is known (D37, rule 6).
 */
export function PromoteDialog({ open, owner, draft, onPromote, onClose }: PromoteDialogProps) {
  return (
    <Dialog open={open} title="Promote draft to an issue" description="The draft becomes an issue in the repository you choose. Its place on the board is kept." onClose={onClose}>
      <PromoteForm owner={owner} draft={draft} onPromote={onPromote} onClose={onClose} />
    </Dialog>
  );
}

function PromoteForm({ owner, draft, onPromote, onClose }: Omit<PromoteDialogProps, "open">) {
  const selectId = useId();
  const manualId = useId();
  const [repos, setRepos] = useState<RepoInfo[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [choice, setChoice] = useState("");
  const [manual, setManual] = useState("");
  const [manualRepo, setManualRepo] = useState<RepoInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.listRepos(owner).then(
      (result) => {
        if (!alive) return;
        setRepos(result.repos.filter((r) => !r.archived && r.hasIssuesEnabled !== false && (r.viewerPermission === null || WRITE.has(r.viewerPermission))));
      },
      (err: Error) => {
        if (alive) setListError(err.message);
      },
    );
    return () => {
      alive = false;
    };
  }, [owner]);

  // A typed repository is looked up to learn its visibility. Until that answer arrives, confirm stays disabled.
  useEffect(() => {
    setManualRepo(null);
    const m = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/.exec(manual.trim());
    if (!m) return;
    let alive = true;
    setChecking(true);
    const timer = setTimeout(() => {
      api.getRepo(m[1]!, m[2]!).then(
        (repo) => {
          if (alive) setManualRepo(repo);
        },
        (err: Error) => {
          if (alive) setError(err.message);
        },
      ).finally(() => {
        if (alive) setChecking(false);
      });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [manual]);

  const { selected, target } = promoteTarget({ repos, choice, manual, manualRepo });
  const rule = repoWriteWarning(selected ? selected.visibility : null);
  const ready = Boolean(target) && selected !== null && rule.canConfirm && !busy;

  return (
    <form
      className="confirm-form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!ready || !selected) return;
        setBusy(true);
        setError(null);
        const failed = await onPromote(selected.nameWithOwner, rule.visibilityConfirm);
        setBusy(false);
        if (failed === null) onClose();
        else setError(`The draft was not promoted: ${failed}`);
      }}
    >
      {!listError && (
        <>
          <label htmlFor={selectId} className="field-label">
            Repository
          </label>
          <select id={selectId} value={choice} disabled={repos === null || busy} onChange={(event) => setChoice(event.target.value)}>
            <option value="">{repos === null ? "Loading repositories…" : "Choose a repository"}</option>
            {(repos ?? []).map((r) => (
              <option key={r.id} value={r.nameWithOwner}>
                {r.nameWithOwner} ({r.visibility.toLowerCase()})
              </option>
            ))}
          </select>
          {repos !== null && repos.length === 0 && <p className="muted small">No repositories on {owner} that you can write to.</p>}
        </>
      )}
      {listError && (
        <p className="error small" role="alert">
          The repository list did not load ({listError}). Type the repository instead.
        </p>
      )}
      <label htmlFor={manualId} className="field-label">
        {listError ? "Repository (owner/name)" : "Or type a repository (owner/name)"}
      </label>
      <input
        id={manualId}
        value={manual}
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
        aria-describedby={listError ? undefined : `${manualId}-hint`}
        onChange={(event) => {
          setError(null);
          setManual(event.target.value);
        }}
      />
      {!listError && (
        <p id={`${manualId}-hint`} className="muted small">
          The list shows up to 100 repositories. A typed repository is used instead of the list choice.
        </p>
      )}

      {target && <VisibilityWarning visibility={selected ? selected.visibility : null} repository={target} action="The new issue's title and body" />}
      {rule.warn && (
        <div className="pj-preview" aria-label="Text that becomes public">
          <p className="field-label">This text becomes public</p>
          <p>
            <b>{draft.title}</b>
          </p>
          {draft.body ? <pre className="pj-preview-body">{draft.body}</pre> : <p className="muted small">The draft has no body.</p>}
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={checking ? "Checking the repository…" : busy ? "Promoting…" : null} />
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="button primary" disabled={!ready}>
          {busy ? "Promoting…" : rule.warn ? "Publish as an issue" : "Promote"}
        </button>
      </div>
    </form>
  );
}
