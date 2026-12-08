import type { CommentInfo, RepoInfo } from "@open-project/core";
import { useCallback, useEffect, useId, useRef, useState, type ComponentRef, type ReactNode } from "react";
import * as api from "../../api";
import type { CloseReason, DiscussionView } from "../../api/discussions";
import { Dialog } from "../../components/Dialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, canConfirmVisibility, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { useLiveInvalidation } from "../../live";
import { useSignedInLogin } from "../../signed-in";
import ChatMessage from "../../zubra/chat-message.zb";
import MessageComposer from "../../zubra/message-composer.zb";
import { Markdown } from "../../markdown/Markdown";
import { formatRoute, type Route } from "../../router";
import { ConvertDialog } from "./ConvertDialog";
import { useRepoInfo } from "./hooks";
import { PollView } from "./PollView";
import { CLOSE_REASONS, canMarkAnswer, convertAvailability, errorText, isDiscussionsDisabled, refreshesDiscussions } from "./view-model";
import "./discussions.css";

/** Top-level comment with its replies (core sends the first 20 of each; DiscussionComment.replies). */
type ThreadComment = DiscussionView["comments"][number] & { replies?: CommentInfo[] };

/** Who a reply answers: the thread's top-level comment id (where GitHub puts it) and the comment shown above the box. */
type ReplyTarget = { threadId: string; author: string; excerpt: string };

/** One comment as a Zubra chat-message: author, date, the Markdown body, and the page's actions under it. */
function Comment({ comment, me, children }: { comment: CommentInfo; me: string | null; children: ReactNode }) {
  return (
    <ChatMessage className="comment" me={me ?? ""} toolbar={false} message={{ id: comment.id, author: comment.author ?? "ghost", text: "", time: Date.parse(comment.createdAt), reactions: {}, replyTo: null }}>
      <Markdown text={comment.body} empty="(empty comment)" />
      <div slot="actions" className="comment-actions">
        {children}
      </div>
    </ChatMessage>
  );
}

/** The first line of a comment, shortened, for "Replying to" above the box. */
export function excerpt(body: string, max = 90): string {
  const line = body.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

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
  const [replying, setReplying] = useState<ReplyTarget | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const composer = useRef<ComponentRef<typeof MessageComposer>>(null);
  const login = useSignedInLogin();
  const [closing, setClosing] = useState(false);
  const [converting, setConverting] = useState(false);
  const generation = useRef(0);
  // Pages of comments after the first 50, read with "Load more comments". A reload reads the same number again.
  const [more, setMore] = useState<{ comments: ThreadComment[]; nextCursor: string | null; pages: number }>({ comments: [], nextCursor: null, pages: 0 });
  const morePages = useRef(0);
  const [loadingMore, setLoadingMore] = useState(false);

  const reload = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const next = await api.getDiscussion(owner, repo, number);
      const pages = morePages.current;
      const extra: ThreadComment[] = [];
      let cursor = next.commentsNextCursor;
      for (let i = 0; i < pages && cursor; i++) {
        const page = await api.moreDiscussionComments(next.id, cursor);
        extra.push(...(page.comments as ThreadComment[]));
        cursor = page.nextCursor;
      }
      if (mine !== generation.current) return;
      setDiscussion(next);
      setMore({ comments: extra, nextCursor: cursor, pages });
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
    setReplying(null);
    setDraft("");
    morePages.current = 0;
    setMore({ comments: [], nextCursor: null, pages: 0 });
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

  /** Reads the next 50 comments and adds them under the ones shown. */
  async function loadMore() {
    if (!discussion) return;
    const cursor = more.pages === 0 ? discussion.commentsNextCursor : more.nextCursor;
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api.moreDiscussionComments(discussion.id, cursor);
      const mine = generation.current;
      if (mine !== generation.current) return;
      morePages.current += 1;
      setMore((m) => ({ comments: [...m.comments, ...(page.comments as ThreadComment[])], nextCursor: page.nextCursor, pages: m.pages + 1 }));
      setStatus(`${page.comments.length} more comment${page.comments.length === 1 ? "" : "s"} loaded.`);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setLoadingMore(false);
    }
  }

  /** Replies go to the top-level comment (GitHub threads one level deep); the composer shows who is answered. */
  function startReply(thread: CommentInfo, to: CommentInfo) {
    setReplying({ threadId: thread.id, author: to.author ?? "ghost", excerpt: excerpt(to.body) });
    requestAnimationFrame(() => composer.current?.querySelector("textarea")?.focus());
  }

  /** Posts the composer's text. The text stays in the box until GitHub has the comment, so a failure loses nothing. */
  async function post(body: string) {
    if (!body.trim() || sending || !canConfirmVisibility(visibility)) return;
    setSending(true);
    const target = replying;
    const ok = await act(target ? "Reply posted." : "Comment posted.", () =>
      api.commentDiscussion(owner, repo, number, {
        body,
        ...(target ? { replyToId: target.threadId } : {}),
        visibilityConfirm: visibilityConfirmFor(visibility),
      }),
    );
    setSending(false);
    if (ok) {
      setDraft("");
      setReplying(null);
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
  const comments = [...(d.comments as ThreadComment[]), ...more.comments];
  const nextCursor = more.pages === 0 ? d.commentsNextCursor : more.nextCursor;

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
        {nextCursor && (
          <p className="muted small">
            Showing {comments.length} of {d.commentCount} comments, oldest first.
          </p>
        )}
        {comments.length === 0 && <p className="muted">No comments yet.</p>}
        <ol className="comment-list">
          {comments.map((c) => (
            <li key={c.id} className={`comment-thread${c.isAnswer ? " answer" : ""}`}>
              <Comment comment={c} me={login}>
                {c.isAnswer && <span className="pill answered">Answer</span>}
                <button type="button" className="link" onClick={() => startReply(c, c)}>
                  Reply <span className="sr-only">to {c.author ?? "ghost"}</span>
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
              </Comment>
              {c.replies && c.replies.length > 0 && (
                <ol className="reply-list" aria-label={`Replies to ${c.author ?? "ghost"}`}>
                  {c.replies.map((r) => (
                    <li key={r.id}>
                      <Comment comment={r} me={login}>
                        {/* GitHub threads one level deep: a reply to a reply joins the same thread. */}
                        <button type="button" className="link" onClick={() => startReply(c, r)}>
                          Reply <span className="sr-only">to {r.author ?? "ghost"}</span>
                        </button>
                      </Comment>
                    </li>
                  ))}
                </ol>
              )}
              {c.replyCount > (c.replies?.length ?? 0) && (
                <p className="muted small reply-more">
                  {c.replyCount - (c.replies?.length ?? 0)} more {c.replyCount - (c.replies?.length ?? 0) === 1 ? "reply" : "replies"} in this thread.{" "}
                  <a href={d.url} target="_blank" rel="noopener noreferrer">
                    Read them on GitHub
                  </a>
                </p>
              )}
            </li>
          ))}
        </ol>
        {nextCursor && (
          <p className="discussion-more">
            <button type="button" className="button" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? "Loading…" : "Load more comments"}
            </button>
          </p>
        )}

        <div className="comment-composer">
          <VisibilityWarning visibility={visibility} repository={repository} action={replying ? "Your reply" : "Your comment"} />
          <MessageComposer
            ref={composer}
            label={replying ? `Reply to ${replying.author}` : "Add a comment"}
            placeholder={replying ? `Reply to ${replying.author}…` : "Add a comment…"}
            value={draft}
            entersends={false}
            sendlabel={sending ? "Posting…" : `${replying ? "Reply" : "Comment"}${visibility === "PUBLIC" ? " publicly" : ""}`}
            disabled={sending || !canConfirmVisibility(visibility)}
            replyto={replying ? { author: replying.author, text: replying.excerpt } : null}
            onValueChange={(event) => setDraft(String(event.detail ?? ""))}
            onReplycancel={() => setReplying(null)}
            onSend={(event) => void post(String(event.detail ?? ""))}
          />
        </div>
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
