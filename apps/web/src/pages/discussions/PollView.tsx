import type { PollInfo, RepoInfo } from "@open-project/core";
import { useId, useState, type FormEvent } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, canConfirmVisibility } from "../../components/VisibilityWarning";
import { errorText, pollRows, voteBlockReason, voteCountText, voteNeedsConfirm } from "./view-model";

export interface PollViewProps {
  poll: PollInfo;
  repository: string;
  visibility: RepoInfo["visibility"] | null;
  /** Sends the vote. The page re-reads the poll afterwards, because no vote webhook exists (D14). */
  onVote: (pollOptionId: string) => Promise<void>;
}

/**
 * Poll options with counts and shares. The vote control is disabled when GitHub says viewerCanVote is false.
 * There is no un-vote route, so a vote on a public repository is confirmed first (D14, critic 2 item 8).
 */
export function PollView({ poll, repository, visibility, onVote }: PollViewProps) {
  const name = useId();
  const rows = pollRows(poll);
  const blocked = voteBlockReason(poll);
  const [choice, setChoice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = rows.find((r) => r.id === choice) ?? null;

  async function send() {
    if (!choice) return;
    setBusy(true);
    setError(null);
    try {
      await onVote(choice);
      setConfirming(false);
      setChoice(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!choice || blocked || busy || !canConfirmVisibility(visibility)) return;
    if (voteNeedsConfirm(visibility)) setConfirming(true);
    else void send();
  }

  return (
    <section className="poll" aria-label="Poll">
      <form onSubmit={submit}>
        <fieldset className="poll-options" disabled={blocked !== null || busy}>
          <legend className="poll-question">{poll.question}</legend>
          {rows.map((row) => (
            <div key={row.id} className={`poll-option${row.isViewerChoice ? " mine" : ""}`}>
              <label className="poll-label">
                {blocked === null && (
                  <input type="radio" name={name} value={row.id} checked={choice === row.id} onChange={() => setChoice(row.id)} />
                )}
                <span className="poll-text">{row.text}</span>
                {row.isViewerChoice && <span className="pill answered">Your vote</span>}
                <span className="poll-count">
                  {row.percent}% <span className="muted">({voteCountText(row.votes)})</span>
                </span>
              </label>
              <div className={`poll-bar${row.isLeading ? " leading" : ""}`} aria-hidden="true">
                <span style={{ width: `${row.percent}%` }} />
              </div>
            </div>
          ))}
        </fieldset>
        <p className="muted small">{voteCountText(poll.totalVotes)} in total.</p>
        {blocked !== null ? (
          <p className="muted">{blocked}</p>
        ) : (
          <>
            {voteNeedsConfirm(visibility) || visibility === null ? (
              <VisibilityWarning visibility={visibility} repository={repository} action="Your vote" />
            ) : null}
            <button type="submit" className="button primary" disabled={!choice || busy || !canConfirmVisibility(visibility)}>
              {busy ? "Voting…" : "Vote"}
            </button>
          </>
        )}
        {error && !confirming && <p className="error">{error}</p>}
        <LiveRegion message={error} tone="alert" />
      </form>

      <ConfirmDialog
        open={confirming}
        title="Vote publicly?"
        description={
          <>
            <VisibilityWarning visibility={visibility} repository={repository} action="Your vote" />
            <p>
              You are voting for <b>{chosen?.text ?? ""}</b>. GitHub has no way to take a vote back.
            </p>
          </>
        }
        confirmLabel="Vote"
        busy={busy}
        error={error}
        onConfirm={send}
        onCancel={() => {
          setConfirming(false);
          setError(null);
        }}
      />
    </section>
  );
}
