import type { CommentInfo, RepoInfo } from "@open-project/core";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as api from "../../api";
import type { CloseReason, DiscussionView } from "../../api/discussions";
import { Dialog } from "../../components/Dialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, canConfirmVisibility, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { useLiveInvalidation } from "../../live";
import { Markdown } from "../../markdown/Markdown";
import { formatRoute, type Route } from "../../router";
import { ConvertDialog } from "./ConvertDialog";
import { useRepoInfo } from "./hooks";
import { PollView } from "./PollView";
import { CLOSE_REASONS, canMarkAnswer, convertAvailability, errorText, isDiscussionsDisabled, refreshesDiscussions } from "./view-model";
import "./discussions.css";

/** Top-level comment with its replies (core sends the first 20 of each; DiscussionComment.replies). */
type ThreadComment = DiscussionView["comments"][number] & { replies?: CommentInfo[] };

/** Discussion page: body, poll, comments with replies, answer, close and reopen, convert (section 3.7). */
export function DiscussionPage({ route }: { route: Extract<Route, { name: "discussion" }> }) {
  const { owner, repo, number } = route;
  const repository = `${owner}/${repo}`;
  const { repo: info, error: repoError } = useRepoInfo(owner, repo);
  const visibility = info?.visibility ?? null;
  const [discussion, setDiscussion] = useState<DiscussionView | null>(null);
  const [disabled, setDisabled] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [converting, setConverting] = useState(false);
  const generation = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const next = await api.getDiscussion(owner, repo, number);
      if (mine !== generation.current) return;
      setDiscussion(next);
      setLoadError(null);
    } catch (err) {
      if (mine !== generation.current) return;
      if (isDiscussionsDisabled(err)) setDisabled(true);
      else setLoadError(errorText(err));
    }
  }, [owner, repo, number]);

  useEffect(() => {
    setDiscussion(null);
    setDisabled(false);
    setLoadError(null);
    setReplyTo(null);
    void reload();
  }, [reload]);

  useLiveInvalidation({ kind: "repo", owner, repo }, (message) => {
    if (refreshesDiscussions(message.kind)) void reload();
  });

  /** Runs one write, announces the outcome and re-reads the discussion from GitHub. */
  async function act(label: string, run: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setActionError(null);
    setStatus(null);
    try {
      await run();
      setStatus(label);
      await reload();
      return true;
    } catch (err) {
      setActionError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (disabled) {
    return (
      <section className="discussion-page">
        <h1 tabIndex={-1}>Discussions are not enabled</h1>
        <p className="banner warn">
          Discussions are turned off on <b>{repository}</b>, so this discussion cannot be shown or changed here.
        </p>
        <a href={formatRoute({ name: "repo", owner, repo, tab: "overview" })}>Back to {repository}</a>
      </section>
    );
  }
  if (loadError && !discussion) {
    return (
      <section className="discussion-page">
        <h1 tabIndex={-1}>Discussion unavailable</h1>
        <p className="error" role="alert">
          {loadError}
        </p>
        <a href={formatRoute({ name: "repo", owner, repo, tab: "discussions" })}>Back to discussions</a>
      </section>
    );
  }
  if (!discussion) {
    return (
      <section className="discussion-page">
        <h1 tabIndex={-1}>Loading discussion #{number}…</h1>
      </section>
    );
  }

  const d = discussion;
  const availability = convertAvailability(d, info);
  const comments = d.comments as ThreadComment[];

  return (
    <article className="discussion-page">
      <p className="small">
        <a href={formatRoute({ name: "repo", owner, repo, tab: "discussions" })}>{repository} discussions</a>
      </p>
      <h1 className="page-title" tabIndex={-1}>
        {d.title} <span className="muted">#{d.number}</span>
      </h1>
      <div className="discussion-meta">
        <span className="pill">{d.category.name}</span>
        {d.state === "CLOSED" ? <span className="pill closed">Closed</span> : <span className="pill open">Open</span>}
        {d.answered && <span className="pill answered">Answered</span>}
        <span className="muted small">
          Started by {d.author ?? "ghost"} ·{" "}
          <a href={d.url} target="_blank" rel="noopener noreferrer">
            Open on GitHub
          </a>
        </span>
      </div>

      {repoError && <p className="muted small">Repository details could not load ({repoError}), so public writes stay disabled.</p>}

      {availability.kind === "converted" && (
        <p className="banner ok">
          {availability.issue ? (
            <>
              Converted to issue{" "}
              <a href={formatRoute({ name: "issue", owner, repo, number: availability.issue.number })}>
                #{availability.issue.number} {availability.issue.title}
              </a>
              .
            </>
          ) : (
            <>This discussion was converted to an issue you cannot open.</>
          )}
        </p>
      )}

      <div className="discussion-actions">
        {d.state === "OPEN" ? (
          <button type="button" className="button" onClick={() => setClosing(true)} disabled={busy}>
            Close discussion
          </button>
        ) : (
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() => void act("Discussion reopened.", () => api.setDiscussionState(owner, repo, number, { state: "OPEN" }))}
          >
            Reopen discussion
          </button>
        )}
        {availability.kind === "available" && (
          <button type="button" className="button" onClick={() => setConverting(true)} disabled={busy}>
            Convert to issue
          </button>
        )}
        {availability.kind === "unavailable" && <span className="muted small">Convert to issue: {availability.reason}</span>}
      </div>

      {actionError && <p className="error">{actionError}</p>}
      <LiveRegion message={actionError} tone="alert" />
      <LiveRegion message={busy ? "Working…" : status} />

      <Markdown text={d.body} />

      {d.poll && (
        <PollView
          poll={d.poll}
          repository={repository}
          visibility={visibility}
          onVote={async (pollOptionId) => {
            // The view re-reads after the vote: GitHub sends no vote webhook (D14).
            await api.voteDiscussionPoll(owner, repo, number, { pollOptionId, visibilityConfirm: visibilityConfirmFor(visibility) });
            setStatus("Vote recorded.");
            await reload();
          }}
        />
      )}

      <section className="discussion-comments" aria-labelledby="comments-heading">
        <h2 id="comments-heading">Comments</h2>
        {d.commentCount > comments.length && (
          <p className="muted small">
            Showing the first {comments.length} of {d.commentCount} comments.{" "}
            <a href={d.url} target="_blank" rel="noopener noreferrer">
              Read the rest on GitHub
            </a>
            .
          </p>
        )}
        {comments.length === 0 && <p className="muted">No comments yet.</p>}
        <ol className="comment-list">
          {comments.map((c) => (
            <li key={c.id} className={`comment${c.isAnswer ? " answer" : ""}`}>
              <div className="comment-head small">
                <b>{c.author ?? "ghost"}</b> <time dateTime={c.createdAt}>{new Date(c.createdAt).toLocaleString()}</time>
                {c.isAnswer && <span className="pill answered">Answer</span>}
              </div>
              <Markdown text={c.body} empty="(empty comment)" />
              {c.replies && c.replies.length > 0 && (
                <ol className="reply-list" aria-label={`Replies to ${c.author ?? "ghost"}`}>
                  {c.replies.map((r) => (
                    <li key={r.id} className="comment reply">
                      <div className="comment-head small">
                        <b>{r.author ?? "ghost"}</b> <time dateTime={r.createdAt}>{new Date(r.createdAt).toLocaleString()}</time>
                      </div>
                      <Markdown text={r.body} empty="(empty comment)" />
                    </li>
                  ))}
                </ol>
              )}
              <div className="comment-actions">
                <button
                  type="button"
                  className="link"
                  aria-expanded={replyTo === c.id}
                  onClick={() => setReplyTo(replyTo === c.id ? null : c.id)}
                >
                  Reply
                </button>
                {canMarkAnswer(d, c) && (
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={() => void act("Marked as the answer.", () => api.markAnswer(owner, repo, number, c.id))}
                  >
                    Mark as answer
                  </button>
                )}
              </div>
              {replyTo === c.id && (
                <CommentForm
                  label={`Reply to ${c.author ?? "ghost"}`}
                  submitLabel="Reply"
                  repository={repository}
                  visibility={visibility}
                  autoFocus
                  onSubmit={(body) =>
                    act("Reply posted.", () =>
                      api.commentDiscussion(owner, repo, number, { body, replyToId: c.id, visibilityConfirm: visibilityConfirmFor(visibility) }),
                    ).then((ok) => {
                      if (ok) setReplyTo(null);
                      return ok;
                    })
                  }
                  onCancel={() => setReplyTo(null)}
                />
              )}
            </li>
          ))}
        </ol>

        <CommentForm
          label="Add a comment"
          submitLabel="Comment"
          repository={repository}
          visibility={visibility}
          onSubmit={(body) =>
            act("Comment posted.", () => api.commentDiscussion(owner, repo, number, { body, visibilityConfirm: visibilityConfirmFor(visibility) }))
          }
        />
      </section>

      <CloseDialog
        open={closing}
        onClose={() => setClosing(false)}
        onSubmit={async (reason) => {
          const ok = await act("Discussion closed.", () => api.setDiscussionState(owner, repo, number, { state: "CLOSED", reason }));
          if (ok) setClosing(false);
        }}
        busy={busy}
        error={actionError}
      />

      {availability.kind === "available" && (
        <ConvertDialog
          open={converting}
          owner={owner}
          repo={repo}
          discussion={d}
          visibility={visibility}
          onClose={() => setConverting(false)}
          onConverted={({ issue, existing }) => {
            setConverting(false);
            setStatus(existing ? `Already converted to issue #${issue.number}.` : `Created issue #${issue.number}.`);
            void reload();
          }}
        />
      )}
    </article>
  );
}

function CommentForm(props: {
  label: string;
  submitLabel: string;
  repository: string;
  visibility: RepoInfo["visibility"] | null;
  autoFocus?: boolean;
  /** Resolves true when the comment was posted, so the field is cleared. */
  onSubmit: (body: string) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const id = useId();
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const ready = body.trim() !== "" && canConfirmVisibility(props.visibility);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || sending) return;
    setSending(true);
    const ok = await props.onSubmit(body);
    setSending(false);
    if (ok) setBody("");
  }

  return (
    <form className="comment-form" onSubmit={submit}>
      <label className="field" htmlFor={id}>
        <span className="field-label">{props.label}</span>
        <textarea id={id} value={body} onChange={(e) => setBody(e.target.value)} maxLength={65536} rows={4} autoFocus={props.autoFocus} />
      </label>
      <VisibilityWarning visibility={props.visibility} repository={props.repository} action="Your comment" />
      <div className="dialog-actions">
        {props.onCancel && (
          <button type="button" className="button" onClick={props.onCancel} disabled={sending}>
            Cancel
          </button>
        )}
        <button type="submit" className="button primary" disabled={!ready || sending}>
          {sending ? "Posting…" : props.visibility === "PUBLIC" ? `${props.submitLabel} publicly` : props.submitLabel}
        </button>
      </div>
    </form>
  );
}

function CloseDialog(props: { open: boolean; busy: boolean; error: string | null; onClose: () => void; onSubmit: (reason: CloseReason) => Promise<void> }) {
  const id = useId();
  const [reason, setReason] = useState<CloseReason>("RESOLVED");

  useEffect(() => {
    if (props.open) setReason("RESOLVED");
  }, [props.open]);

  return (
    <Dialog open={props.open} title="Close discussion" onClose={props.onClose}>
      <form
        className="discussion-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!props.busy) void props.onSubmit(reason);
        }}
      >
        <label className="field" htmlFor={id}>
          <span className="field-label">Reason</span>
          <select id={id} value={reason} onChange={(e) => setReason(e.target.value as CloseReason)}>
            {CLOSE_REASONS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        {props.error && <p className="error">{props.error}</p>}
        <LiveRegion message={props.error} tone="alert" />
        <div className="dialog-actions">
          <button type="button" className="button" onClick={props.onClose} disabled={props.busy}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={props.busy}>
            {props.busy ? "Closing…" : "Close discussion"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
