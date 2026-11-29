import type { PullFile, ReviewThread } from "@open-project/core";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import * as api from "../../api/pulls";
import type { PullView, ReviewEvent } from "../../api/pulls";
import { VisibilityWarning, canConfirmVisibility, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { DiffFile, ThreadView } from "./DiffFile";
import {
  REVIEW_EVENTS,
  SELF_APPROVAL_NOTE,
  errorText,
  headMoved,
  headMovedNotice,
  reviewBodyError,
  reviewEventDisabled,
  type Side,
} from "./view-model";

const FILES_PER_PAGE = 100;

export interface ReviewWorkspaceProps {
  owner: string;
  repo: string;
  pull: PullView;
  /** Re-reads the pull request after a write. */
  onChanged: () => void;
  announce: (message: string) => void;
  alert: (message: string) => void;
}

/**
 * The review workspace: changed files with their diff (REST patches, 100 files a page, at most 3,000), the
 * review threads inline, and review submission (comment, approve, request changes). Every write acts as
 * the signed-in person, and a public repository shows VisibilityWarning first.
 */
export function ReviewWorkspace({ owner, repo, pull, onChanged, announce, alert }: ReviewWorkspaceProps) {
  const headingId = useId();
  const repository = `${owner}/${repo}`;
  const visibilityConfirm = visibilityConfirmFor(pull.visibility);

  const [files, setFiles] = useState<PullFile[]>([]);
  const [pagesLoaded, setPagesLoaded] = useState(0);
  const [lastPageFull, setLastPageFull] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const seq = useRef(0);
  // The head whose diff the person is reading. A live re-read moves pull.headOid; this stays until the person
  // asks for the new commits, so an approval names the head they actually saw.
  const [seenHead, setSeenHead] = useState<string | null>(pull.headOid);
  const moved = headMoved(seenHead, pull.headOid);
  const movedNotice = headMovedNotice(seenHead, pull.headOid);

  const loadPage = useCallback(
    (page: number) => {
      const mine = ++seq.current;
      setLoadingFiles(true);
      setFilesError(null);
      api.pullFiles(owner, repo, pull.number, page).then(
        (list) => {
          if (mine !== seq.current) return;
          setFiles((previous) => (page === 1 ? list : [...previous, ...list]));
          setPagesLoaded(page);
          setLastPageFull(list.length === FILES_PER_PAGE);
          setLoadingFiles(false);
        },
        (err: unknown) => {
          if (mine !== seq.current) return;
          setFilesError(errorText(err));
          setLoadingFiles(false);
        },
      );
    },
    [owner, repo, pull.number],
  );

  // A new head brings new patches once the person asks for them; a reload with the same head keeps what is loaded.
  useEffect(() => {
    loadPage(1);
  }, [loadPage, seenHead]);

  const viewed = useMemo(() => new Map(pull.files.map((file) => [file.path, file.viewed])), [pull.files]);
  const threadsByPath = useMemo(() => {
    const map = new Map<string, ReviewThread[]>();
    for (const thread of pull.threads) map.set(thread.path, [...(map.get(thread.path) ?? []), thread]);
    return map;
  }, [pull.threads]);
  const loadedPaths = new Set(files.map((file) => file.path));
  const otherThreads = pull.threads.filter((thread) => !loadedPaths.has(thread.path));
  const unresolved = pull.threads.filter((thread) => !thread.resolved).length;
  const moreFiles = lastPageFull && files.length < pull.files.length;

  /** Runs a write, announces the outcome, re-reads the pull request, and rethrows so the form can show it. */
  async function write(run: () => Promise<void>, done: string) {
    try {
      await run();
    } catch (err) {
      alert(errorText(err));
      throw err;
    }
    announce(done);
    onChanged();
  }

  const actions = {
    comment: (input: { path: string; line: number; side: Side; body: string }) =>
      write(
        // The line was chosen on this head's diff; the server refuses it if the head has moved.
        () => api.addThread(owner, repo, pull.number, { ...input, ...(pull.headOid ? { expectedHeadOid: pull.headOid } : {}), visibilityConfirm }),
        "Comment added to your pending review.",
      ),
    reply: (threadId: string, body: string) =>
      write(() => api.replyThread(owner, repo, pull.number, threadId, body, visibilityConfirm), "Reply posted."),
    resolve: (threadId: string, resolved: boolean) =>
      write(() => api.setThreadResolved(owner, repo, pull.number, threadId, resolved), resolved ? "Conversation resolved." : "Conversation reopened."),
  };

  return (
    <section className="pulls-section review-workspace" aria-labelledby={headingId}>
      <h2 id={headingId}>Files and review</h2>
      <p className="muted">
        {pull.files.length} {pull.files.length === 1 ? "file" : "files"} changed, {unresolved} unresolved{" "}
        {unresolved === 1 ? "conversation" : "conversations"}.
      </p>
      {movedNotice && (
        <div className="banner warn" role="alert">
          <p>{movedNotice}</p>
          <button type="button" className="button" onClick={() => setSeenHead(pull.headOid)}>
            Show the new commits
          </button>
        </div>
      )}

      {files.map((file) => (
        <DiffFile
          key={file.path}
          file={file}
          viewed={viewed.get(file.path)}
          threads={threadsByPath.get(file.path) ?? []}
          pullUrl={pull.url}
          visibility={pull.visibility}
          repository={repository}
          comment={actions.comment}
          reply={actions.reply}
          resolve={actions.resolve}
        />
      ))}

      {loadingFiles && (
        <p className="muted" role="status">
          Loading changed files…
        </p>
      )}
      {filesError && (
        <p className="error">
          The changed files could not load: {filesError}{" "}
          <button type="button" className="link" onClick={() => loadPage(Math.max(pagesLoaded, 0) + 1)}>
            Try again
          </button>
        </p>
      )}
      {moreFiles && !loadingFiles && (
        <button type="button" className="button" onClick={() => loadPage(pagesLoaded + 1)}>
          Load more files ({files.length} of {pull.files.length} shown)
        </button>
      )}

      {otherThreads.length > 0 && (
        <div className="unplaced-threads">
          <h3>Conversations on files not shown above</h3>
          {otherThreads.map((thread) => (
            <ThreadView key={thread.id} thread={thread} visibility={pull.visibility} repository={repository} reply={actions.reply} resolve={actions.resolve} />
          ))}
        </div>
      )}

      <ReviewForm
        owner={owner}
        repo={repo}
        pull={pull}
        seenHead={seenHead}
        moved={moved}
        onChanged={onChanged}
        announce={announce}
        alert={alert}
      />
    </section>
  );
}

/**
 * Comment, approve or request changes. Approve is disabled on one's own pull request. Submitting is disabled
 * while new commits the person has not looked at are on the head (`moved`).
 */
function ReviewForm({
  owner,
  repo,
  pull,
  seenHead,
  moved,
  onChanged,
  announce,
  alert,
}: ReviewWorkspaceProps & { seenHead: string | null; moved: boolean }) {
  const ids = { heading: useId(), body: useId(), note: useId(), events: useId() };
  const [event, setEvent] = useState<ReviewEvent>("COMMENT");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // If the viewer wrote the pull request, approve stays unavailable.
  useEffect(() => {
    if (reviewEventDisabled(event, pull.viewerDidAuthor)) setEvent("COMMENT");
  }, [event, pull.viewerDidAuthor]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || moved) return;
    const problem = reviewBodyError(event, body);
    if (problem) {
      setError(problem);
      alert(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.submitReview(owner, repo, pull.number, {
        event,
        ...(body.trim() === "" ? {} : { body }),
        // An approval names the head the person saw, not the live one, so a later push cannot ride on it.
        ...(event === "APPROVE" && seenHead ? { expectedHeadOid: seenHead } : {}),
        visibilityConfirm: visibilityConfirmFor(pull.visibility),
      });
      setBody("");
      announce(event === "APPROVE" ? "Approved." : event === "REQUEST_CHANGES" ? "Changes requested." : "Review submitted.");
      onChanged();
    } catch (err) {
      const message = errorText(err);
      setError(message);
      alert(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="review-form" aria-labelledby={ids.heading}>
      <h3 id={ids.heading}>Submit a review</h3>
      {pull.viewerPendingReviewId && <p className="muted">You have a pending review. Its inline comments are sent with this review.</p>}
      <form onSubmit={submit} className="stack">
        <fieldset className="radio-group">
          <legend>Review</legend>
          {REVIEW_EVENTS.map((option) => {
            const disabled = reviewEventDisabled(option.event, pull.viewerDidAuthor);
            return (
              <label key={option.event} className="radio">
                <input
                  type="radio"
                  name={ids.events}
                  value={option.event}
                  checked={event === option.event}
                  disabled={busy || disabled}
                  aria-describedby={disabled ? ids.note : undefined}
                  onChange={() => setEvent(option.event)}
                />
                {option.label}
              </label>
            );
          })}
        </fieldset>
        {pull.viewerDidAuthor && (
          <p id={ids.note} className="muted">
            {SELF_APPROVAL_NOTE}
          </p>
        )}
        <label htmlFor={ids.body} className="field">
          {event === "APPROVE" ? "Comment (optional)" : "Comment (required)"}
          <textarea id={ids.body} rows={5} value={body} maxLength={65536} onChange={(e) => setBody(e.target.value)} disabled={busy} />
        </label>
        <VisibilityWarning visibility={pull.visibility} repository={`${owner}/${repo}`} action="Your review" />
        {error && <p className="error">{error}</p>}
        <div>
          <button type="submit" className="button primary" disabled={busy || moved || !canConfirmVisibility(pull.visibility)}>
            {busy ? "Submitting…" : "Submit review"}
          </button>
        </div>
      </form>
    </section>
  );
}
