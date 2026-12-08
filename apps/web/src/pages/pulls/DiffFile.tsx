import type { PullFile, RepoInfo, ReviewThread } from "@open-project/core";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactElement } from "react";
import { VisibilityWarning, canConfirmVisibility } from "../../components/VisibilityWarning";
import { Markdown } from "../../markdown/Markdown";
import {
  LARGE_DIFF_LINES,
  errorText,
  fileStatusText,
  isCommentable,
  parsePatch,
  placeThreads,
  whenText,
  type DiffLine,
  type Side,
} from "./view-model";

type Visibility = RepoInfo["visibility"] | null;

export interface ThreadActions {
  reply(threadId: string, body: string): Promise<void>;
  resolve(threadId: string, resolved: boolean): Promise<void>;
}

export interface DiffFileProps extends ThreadActions {
  file: PullFile;
  /** viewerViewedState from the detail: VIEWED, UNVIEWED or DISMISSED. */
  viewed: string | undefined;
  threads: ReviewThread[];
  /** The pull request's GitHub page, for diffs GitHub does not send. */
  pullUrl: string | null;
  visibility: Visibility;
  repository: string;
  comment(input: { path: string; line: number; side: Side; body: string }): Promise<void>;
}

/**
 * One changed file: the diff from the REST patch with line numbers, the review threads under the lines
 * they belong to, and a form for an inline comment. The form opens when a line number is clicked, which fills
 * it in, or from the "comment on a line" button under the diff. The line-number buttons are left out of the tab
 * order because that button and the form are the keyboard path.
 */
export function DiffFile({ file, viewed, threads, pullUrl, visibility, repository, comment, reply, resolve }: DiffFileProps) {
  const ids = { heading: useId(), side: useId(), line: useId(), body: useId() };
  const lines = useMemo(() => (file.patch === null ? [] : parsePatch(file.patch)), [file.patch]);
  const placed = useMemo(() => placeThreads(lines, threads), [lines, threads]);
  const [showLarge, setShowLarge] = useState(false);
  const [side, setSide] = useState<Side>("RIGHT");
  const [lineText, setLineText] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  // The comment form stays closed until a line number is clicked (or the button below is), so a long diff is not
  // a stack of empty forms. `focusBody` asks for focus once the form is on the page.
  const [formOpen, setFormOpen] = useState(false);
  const [focusBody, setFocusBody] = useState(0);
  useEffect(() => {
    if (focusBody > 0) bodyRef.current?.focus();
  }, [focusBody]);
  const large = lines.length > LARGE_DIFF_LINES;
  const showDiff = lines.length > 0 && (!large || showLarge);

  function pick(nextSide: Side, line: number) {
    setSide(nextSide);
    setLineText(String(line));
    setError(null);
    setFormOpen(true);
    setFocusBody((n) => n + 1);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const line = Number(lineText);
    if (!Number.isInteger(line) || line < 1) return setError("Enter a line number from the diff.");
    if (!isCommentable(lines, side, line)) {
      return setError(`Line ${line} is not in this diff on the ${side === "RIGHT" ? "head" : "base"} side.`);
    }
    if (body.trim() === "") return setError("Write the comment.");
    setBusy(true);
    setError(null);
    try {
      await comment({ path: file.path, line, side, body });
      setBody("");
      setLineText("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const lineButton = (buttonSide: Side, line: number) => (
    <button
      type="button"
      tabIndex={-1}
      className="diff-line-button"
      onClick={() => pick(buttonSide, line)}
      aria-label={`Comment on ${buttonSide === "RIGHT" ? "head" : "base"} line ${line}`}
    >
      {line}
    </button>
  );

  return (
    <section className="diff-file" aria-labelledby={ids.heading}>
      <header className="diff-file-head">
        <h3 id={ids.heading} className="diff-path">
          {file.path}
        </h3>
        <span className="muted small">
          {fileStatusText(file.status)}, +{file.additions} -{file.deletions}
        </span>
        {viewed === "VIEWED" && <span className="pill">viewed</span>}
        {viewed === "DISMISSED" && <span className="pill">changed since viewed</span>}
      </header>

      {file.patch === null && (
        <p className="muted">
          GitHub did not send a diff for this file (it may be binary or too large).{" "}
          {pullUrl && (
            <a href={`${pullUrl}/files`} target="_blank" rel="noopener noreferrer">
              View it on GitHub
            </a>
          )}
        </p>
      )}
      {large && !showLarge && (
        <p className="muted">
          This diff has {lines.length} lines.{" "}
          <button type="button" className="link" onClick={() => setShowLarge(true)}>
            Show the diff
          </button>{" "}
          {pullUrl && (
            <a href={`${pullUrl}/files`} target="_blank" rel="noopener noreferrer">
              or view it on GitHub
            </a>
          )}
        </p>
      )}

      {showDiff && (
        <div className="diff-scroll">
          <table className="diff-table">
            <caption className="sr-only">Changes in {file.path}</caption>
            <thead className="sr-only">
              <tr>
                <th scope="col">Base line</th>
                <th scope="col">Head line</th>
                <th scope="col">Change</th>
                <th scope="col">Code</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, index) => (
                <Fragment key={index}>
                  <DiffRow line={line} lineButton={lineButton} />
                  {placed.byLine.get(index)?.map((thread) => (
                    <tr key={thread.id} className="diff-thread-row">
                      <td colSpan={4}>
                        <ThreadView thread={thread} visibility={visibility} repository={repository} reply={reply} resolve={resolve} />
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {placed.unplaced.length > 0 && (
        <div className="unplaced-threads">
          <h4>Conversations not shown in this diff</h4>
          {placed.unplaced.map((thread) => (
            <ThreadView key={thread.id} thread={thread} visibility={visibility} repository={repository} reply={reply} resolve={resolve} />
          ))}
        </div>
      )}

      {lines.length > 0 && !formOpen && (
        <p className="diff-comment-hint muted small">
          Click a line number to comment on that line, or{" "}
          <button type="button" className="link" onClick={() => setFormOpen(true)}>
            comment on a line of {file.path}
          </button>
          .
        </p>
      )}
      {lines.length > 0 && formOpen && (
        <form className="diff-comment-form" onSubmit={submit}>
          <fieldset className="inline-fields">
            <legend>Comment on a line of {file.path}</legend>
            <label htmlFor={ids.side}>
              Side
              <select id={ids.side} value={side} onChange={(event) => setSide(event.target.value as Side)} disabled={busy}>
                <option value="RIGHT">Head (new file)</option>
                <option value="LEFT">Base (old file)</option>
              </select>
            </label>
            <label htmlFor={ids.line}>
              Line
              <input
                id={ids.line}
                type="number"
                inputMode="numeric"
                min={1}
                value={lineText}
                onChange={(event) => setLineText(event.target.value)}
                disabled={busy}
              />
            </label>
          </fieldset>
          <label htmlFor={ids.body} className="field">
            Comment
            <textarea id={ids.body} ref={bodyRef} rows={3} value={body} maxLength={65536} onChange={(event) => setBody(event.target.value)} disabled={busy} />
          </label>
          <p className="muted small">The comment joins your pending review. Others see it when you submit the review.</p>
          <VisibilityWarning visibility={visibility} repository={repository} action="This comment" />
          {error && <ErrorNote message={error} />}
          <div>
            <button type="submit" className="button" disabled={busy || !canConfirmVisibility(visibility)}>
              {busy ? "Adding…" : "Add to review"}
            </button>{" "}
            <button type="button" className="button" onClick={() => setFormOpen(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/** An error from an inline comment or a reply. It is an alert, so it is announced as soon as it appears. */
export function ErrorNote({ message }: { message: string }) {
  return (
    <p className="error" role="alert">
      {message}
    </p>
  );
}

function DiffRow({ line, lineButton }: { line: DiffLine; lineButton: (side: Side, line: number) => ReactElement }) {
  if (line.kind === "hunk" || line.kind === "meta") {
    return (
      <tr className={`diff-row ${line.kind}`}>
        <td colSpan={4} className="diff-note">
          {line.text}
        </td>
      </tr>
    );
  }
  return (
    <tr className={`diff-row ${line.kind}`}>
      <td className="diff-num">{line.kind === "del" && line.oldLine !== null ? lineButton("LEFT", line.oldLine) : (line.oldLine ?? "")}</td>
      <td className="diff-num">{line.kind !== "del" && line.newLine !== null ? lineButton("RIGHT", line.newLine) : ""}</td>
      <td className="diff-mark" aria-hidden="true">
        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : ""}
      </td>
      <td className="diff-code">
        {line.kind === "add" && <span className="sr-only">Added: </span>}
        {line.kind === "del" && <span className="sr-only">Removed: </span>}
        {line.text}
      </td>
    </tr>
  );
}

/** A review thread: its comments, a reply form, and resolve or unresolve. */
export function ThreadView({
  thread,
  visibility,
  repository,
  reply,
  resolve,
}: ThreadActions & { thread: ReviewThread; visibility: Visibility; repository: string }) {
  const replyId = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"reply" | "resolve" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(kind: "reply" | "resolve", run: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await run();
      if (kind === "reply") setText("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={`thread${thread.resolved ? " resolved" : ""}`}>
      <p className="thread-head muted small">
        {thread.path}
        {thread.line !== null ? `:${thread.line}` : ""} on the {thread.side === "LEFT" ? "base" : "head"} side
        {thread.outdated && <span className="pill">outdated</span>}
        {thread.resolved && <span className="pill">resolved</span>}
      </p>
      <ol className="thread-comments">
        {thread.comments.map((comment) => (
          <li key={comment.id}>
            <p className="comment-meta">
              <b>{comment.author ? `@${comment.author}` : "Someone"}</b> <span className="muted small">{whenText(comment.createdAt)}</span>
            </p>
            <Markdown text={comment.body} empty="(empty comment)" />
          </li>
        ))}
      </ol>
      <form
        className="thread-reply"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || text.trim() === "") return setError(text.trim() === "" ? "Write the reply." : null);
          void act("reply", () => reply(thread.id, text));
        }}
      >
        <label htmlFor={replyId} className="field">
          Reply
          <textarea id={replyId} rows={2} value={text} maxLength={65536} onChange={(event) => setText(event.target.value)} disabled={busy !== null} />
        </label>
        <VisibilityWarning visibility={visibility} repository={repository} action="Your reply" />
        {error && <ErrorNote message={error} />}
        <div className="button-row">
          <button type="submit" className="button" disabled={busy !== null || !canConfirmVisibility(visibility)}>
            {busy === "reply" ? "Replying…" : "Reply"}
          </button>
          <button type="button" className="button" disabled={busy !== null} onClick={() => void act("resolve", () => resolve(thread.id, !thread.resolved))}>
            {busy === "resolve" ? "Saving…" : thread.resolved ? "Unresolve conversation" : "Resolve conversation"}
          </button>
        </div>
      </form>
    </div>
  );
}
