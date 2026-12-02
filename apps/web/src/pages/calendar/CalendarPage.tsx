// Calendar feed page: a personal iCalendar subscription per feed. A feed names repositories and boards, and the server reads
// their milestone and iteration dates as the person who created it. The address carries a token that is shown once. The
// client mirrors the server's easy checks so a mistake shows before the request; the server's answer wins when they differ.
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  createCalendarFeed,
  listCalendarFeeds,
  revokeCalendarFeed,
  updateCalendarFeed,
  type CalendarFeedInput,
  type CalendarFeedView,
} from "../../api/calendar";
import { ApiError } from "../../api/client";
import "./calendar.css";

export const LABEL_MAX = 80;
/** At most this many references in each of the two lists, as the server allows. */
export const MAX_SOURCES = 20;
/** The most active feeds one person may have. */
export const MAX_FEEDS = 10;

// The messages the server uses (C0 contract), so the client's pre-check reads the same.
export const REPO_MESSAGE = "Repository references look like owner/name";
export const BOARD_MESSAGE = "Board references look like owner/number";
export const SOURCES_MESSAGE = "Add at least one repository or board";
export const FEED_LIMIT_MESSAGE = `You can have at most ${MAX_FEEDS} calendar feeds`;

// The messages the client gives for its own checks and for a feed that is already gone.
export const LABEL_TEXT_MESSAGE = "The label must be plain text on one line";
export const REVOKED_MESSAGE = "That feed was already revoked.";
export const GONE_MESSAGE = "This feed no longer exists.";

/** What the form holds: the label and the two lists as typed. */
export interface FeedDraft {
  label: string;
  repos: string;
  boards: string;
}

/** The check that failed for each part of the form. */
export type FeedErrors = Partial<Record<"label" | "sources" | "repos" | "boards", string>>;

const EMPTY_DRAFT: FeedDraft = { label: "", repos: "", boards: "" };

// ---- pure helpers (tested without the DOM) ----

const NAME_RE = /^[A-Za-z0-9_.-]+$/;
const BOARD_NUMBER_RE = /^[1-9][0-9]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** An owner or a repository name as the server reads it: no length limit, and "." and ".." are not names. */
function isName(part: string): boolean {
  return NAME_RE.test(part) && part !== "." && part !== "..";
}

/** owner/name, as GitHub names a repository. */
export function isRepoRef(ref: string): boolean {
  const [owner, name, ...rest] = ref.split("/");
  return rest.length === 0 && owner !== undefined && name !== undefined && isName(owner) && isName(name);
}

/** owner/number, where the number is the one in the project's address: no leading zeros, and a safe integer. */
export function isBoardRef(ref: string): boolean {
  const [owner, number, ...rest] = ref.split("/");
  return (
    rest.length === 0 &&
    owner !== undefined &&
    number !== undefined &&
    isName(owner) &&
    BOARD_NUMBER_RE.test(number) &&
    Number.isSafeInteger(Number(number))
  );
}

/** The references typed one per line: trimmed, blank lines dropped, repeats removed, in the order typed. */
export function parseSourceLines(text: string): string[] {
  const refs = new Set<string>();
  for (const line of text.split(/\r\n|\r|\n/)) {
    const ref = line.trim();
    if (ref !== "") refs.add(ref);
  }
  return [...refs];
}

/** The checks the server makes on a feed, for the easy ones. Keyed by the part of the form that failed. */
export function feedErrors(draft: FeedDraft): FeedErrors {
  const errors: FeedErrors = {};
  const label = draft.label.trim();
  if (label === "") errors.label = "Enter a label";
  else if (CONTROL_RE.test(label)) errors.label = LABEL_TEXT_MESSAGE;
  else if ([...label].length > LABEL_MAX) errors.label = `Use at most ${LABEL_MAX} characters for the label`;

  const repos = parseSourceLines(draft.repos);
  const boards = parseSourceLines(draft.boards);
  if (repos.length === 0 && boards.length === 0) errors.sources = SOURCES_MESSAGE;
  if (repos.length > MAX_SOURCES) errors.repos = `Use at most ${MAX_SOURCES} repositories`;
  else if (!repos.every((ref) => isRepoRef(ref))) errors.repos = REPO_MESSAGE;
  if (boards.length > MAX_SOURCES) errors.boards = `Use at most ${MAX_SOURCES} boards`;
  else if (!boards.every((ref) => isBoardRef(ref))) errors.boards = BOARD_MESSAGE;
  return errors;
}

/** The messages for the errors, in form order: the label, then the sources, the repositories and the boards. */
export function errorMessages(errors: FeedErrors): string[] {
  return [errors.label, errors.sources, errors.repos, errors.boards].filter((message): message is string => message !== undefined);
}

/** The message when the person already has as many feeds as the server allows, or null. */
export function feedLimitMessage(activeFeeds: number): string | null {
  return activeFeeds >= MAX_FEEDS ? FEED_LIMIT_MESSAGE : null;
}

/** The request body for a feed: the trimmed label and the references in the order typed. */
export function feedInput(draft: FeedDraft): CalendarFeedInput {
  return { label: draft.label.trim(), repos: parseSourceLines(draft.repos), boards: parseSourceLines(draft.boards) };
}

/** The form values of a feed, for editing it. */
export function draftOf(feed: CalendarFeedView): FeedDraft {
  return { label: feed.label, repos: feed.repos.join("\n"), boards: feed.boards.join("\n") };
}

/** "1 repository" or "2 repositories". */
export function countOf(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "2 repositories, 1 board". A kind with no entries is left out. */
export function sourcesText(feed: Pick<CalendarFeedView, "repos" | "boards">): string {
  const parts: string[] = [];
  if (feed.repos.length > 0) parts.push(countOf(feed.repos.length, "repository", "repositories"));
  if (feed.boards.length > 0) parts.push(countOf(feed.boards.length, "board", "boards"));
  return parts.length > 0 ? parts.join(", ") : "No repositories or boards";
}

/** The created date in the viewer's locale. The raw value is shown when it is not a date. */
export function createdText(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** The text for a failed request: the server's message when it gave one. */
export function messageOf(err: unknown): string {
  return err instanceof Error && err.message !== "" ? err.message : "Something went wrong. Try again.";
}

/** True when the server says the feed is not there (404): it was revoked, or it no longer exists. */
function isGone(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

// ---- the page ----

/** The messages for a failed check or request, with the field errors that go with them. */
interface Problems {
  fields: FeedErrors;
  messages: string[];
}

export function CalendarPage() {
  const [feeds, setFeeds] = useState<CalendarFeedView[] | null>(null);
  // A new object for each failure, so a repeated message is announced again.
  const [listError, setListError] = useState<{ message: string } | null>(null);
  const [draft, setDraft] = useState<FeedDraft>(EMPTY_DRAFT);
  const [problems, setProblems] = useState<Problems | null>(null);
  const [busy, setBusy] = useState(false);
  // The id and address of the feed made last. It is shown once, in its own status region, until that feed is revoked or the
  // next feed is made.
  const [created, setCreated] = useState<{ id: string; url: string } | null>(null);
  const newHeadingId = useId();
  const listHeadingId = useId();
  const listHeading = useRef<HTMLHeadingElement>(null);

  // Reads the whole list from the server. When the read fails, no list is shown: rows that may be out of date are not kept.
  const loadFeeds = useCallback(async () => {
    try {
      const { feeds: found } = await listCalendarFeeds();
      setFeeds(found);
    } catch (err) {
      setFeeds(null);
      setListError({ message: messageOf(err) });
    }
  }, []);

  useEffect(() => {
    void loadFeeds();
  }, [loadFeeds]);

  function retry() {
    setListError(null);
    listHeading.current?.focus();
    void loadFeeds();
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const fields = feedErrors(draft);
    const limit = feedLimitMessage(feeds?.length ?? 0);
    const messages = [...errorMessages(fields), ...(limit === null ? [] : [limit])];
    if (messages.length > 0) {
      setProblems({ fields, messages });
      return;
    }
    setBusy(true);
    setProblems(null);
    try {
      const result = await createCalendarFeed(feedInput(draft));
      setDraft(EMPTY_DRAFT);
      setCreated({ id: result.feed.id, url: result.url });
      // The list is read again, not edited, so it is the server's list with the new feed in it.
      setListError(null);
      await loadFeeds();
    } catch (err) {
      setProblems({ fields: {}, messages: [messageOf(err)] });
    } finally {
      setBusy(false);
    }
  }

  async function saveFeed(id: string, input: CalendarFeedInput): Promise<CalendarFeedView> {
    try {
      const { feed } = await updateCalendarFeed(id, input);
      setFeeds((prev) => prev?.map((row) => (row.id === feed.id ? feed : row)) ?? prev);
      return feed;
    } catch (err) {
      if (!isGone(err)) throw err;
      // Reading the list again removes this feed's row, and with it this editor, so the message is set on the list too.
      setListError({ message: GONE_MESSAGE });
      await loadFeeds();
      throw new Error(GONE_MESSAGE);
    }
  }

  async function revoke(id: string): Promise<void> {
    try {
      await revokeCalendarFeed(id);
    } catch (err) {
      if (isGone(err)) {
        setListError({ message: REVOKED_MESSAGE });
        await loadFeeds();
      } else {
        setListError({ message: messageOf(err) });
      }
      return;
    }
    setListError(null);
    setCreated((prev) => (prev?.id === id ? null : prev));
    setFeeds((prev) => prev?.filter((row) => row.id !== id) ?? prev);
    listHeading.current?.focus();
  }

  const createFields = problems?.fields ?? {};
  return (
    <section className="calendar-page">
      <h1>Calendar feed</h1>
      <p className="calendar-intro">
        Each feed lists the milestone due dates for the repositories it names and the iteration dates for the boards it names, and
        nothing else. Anyone with the feed link can read those dates, so revoke a feed to stop it. Calendar apps refresh subscribed
        calendars on their own schedule, often every few hours.
      </p>

      {created !== null && <CreatedNotice key={created.url} url={created.url} />}

      <section className="calendar-section" aria-labelledby={newHeadingId}>
        <h2 id={newHeadingId}>New feed</h2>
        <form className="calendar-form" noValidate onSubmit={(event) => void create(event)}>
          <Alert messages={problems?.messages ?? []} token={problems} />
          <FeedFields draft={draft} errors={createFields} onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))} />
          <div className="dialog-actions">
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? "Creating…" : "Create feed"}
            </button>
          </div>
        </form>
      </section>

      <section className="calendar-section" aria-labelledby={listHeadingId}>
        <h2 id={listHeadingId} ref={listHeading} tabIndex={-1}>
          Your feeds
        </h2>
        <Alert messages={listError === null ? [] : [listError.message]} token={listError} />
        {feeds === null && listError === null && <p className="muted">Loading calendar feeds…</p>}
        {feeds === null && listError !== null && (
          <div className="dialog-actions">
            <button type="button" className="button" onClick={retry}>
              Try again
            </button>
          </div>
        )}
        {feeds !== null && feeds.length === 0 && <p className="muted">No calendar feeds yet.</p>}
        {feeds !== null && feeds.length > 0 && (
          <ul className="calendar-list">
            {feeds.map((feed) => (
              <FeedRow
                key={feed.id}
                feed={feed}
                onSave={(input) => saveFeed(feed.id, input)}
                onRevoke={() => revoke(feed.id)}
              />
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

/**
 * A failed check or request. Focus moves here when the messages change, and again when the same messages come back under a
 * new token (the problems, or the list error, is a new object each time), so a screen reader announces a repeat.
 */
function Alert({ messages, token }: { messages: string[]; token: unknown }) {
  const ref = useRef<HTMLDivElement>(null);
  const text = messages.join("\n");
  useEffect(() => {
    if (text !== "") ref.current?.focus();
  }, [text, token]);
  if (messages.length === 0) return null;
  return (
    <div className="calendar-alert" role="alert" tabIndex={-1} ref={ref}>
      {messages.map((message, index) => (
        <p key={index}>{message}</p>
      ))}
    </div>
  );
}

/** The new feed's address. It is shown once: the person copies it now, or it cannot be read again. */
function CreatedNotice({ url }: { url: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  function selectLink() {
    field.current?.focus();
    field.current?.select();
  }

  async function copy() {
    const clipboard = globalThis.navigator?.clipboard;
    if (typeof clipboard?.writeText !== "function") {
      selectLink();
      setNote("Select the link and copy it.");
      return;
    }
    try {
      await clipboard.writeText(url);
      setNote("Link copied.");
    } catch {
      selectLink();
      setNote("Could not copy. Select the link and copy it.");
    }
  }

  return (
    <div className="calendar-created" role="status" tabIndex={-1} ref={ref}>
      <p>
        <strong>Calendar feed created.</strong>
      </p>
      <p>Save this link now. It is shown once.</p>
      <label htmlFor={inputId} className="field-label">
        Feed link
      </label>
      <div className="calendar-url-row">
        <input
          id={inputId}
          ref={field}
          className="calendar-url"
          type="text"
          readOnly
          value={url}
          onFocus={(event) => event.currentTarget.select()}
        />
        <button type="button" className="button" onClick={() => void copy()}>
          Copy
        </button>
      </div>
      {note !== null && <p className="calendar-note">{note}</p>}
    </div>
  );
}

/** The label and the two lists. The create form and the edit form both use these. */
function FeedFields({
  draft,
  errors,
  onChange,
}: {
  draft: FeedDraft;
  errors: FeedErrors;
  onChange(patch: Partial<FeedDraft>): void;
}) {
  const base = useId();
  const labelId = `${base}-label`;
  const reposId = `${base}-repos`;
  const boardsId = `${base}-boards`;
  const reposHint = `${base}-repos-hint`;
  const boardsHint = `${base}-boards-hint`;
  return (
    <>
      <div className="field">
        <label htmlFor={labelId} className="field-label">
          Label (required)
        </label>
        <input
          id={labelId}
          type="text"
          value={draft.label}
          required
          aria-invalid={errors.label ? true : undefined}
          onChange={(event) => onChange({ label: event.target.value })}
        />
      </div>
      <div className="field">
        <label htmlFor={reposId} className="field-label">
          Repositories
        </label>
        <p id={reposHint} className="calendar-hint">
          One owner/name per line.
        </p>
        <textarea
          id={reposId}
          rows={4}
          value={draft.repos}
          aria-describedby={reposHint}
          aria-invalid={errors.repos || errors.sources ? true : undefined}
          onChange={(event) => onChange({ repos: event.target.value })}
        />
      </div>
      <div className="field">
        <label htmlFor={boardsId} className="field-label">
          Boards
        </label>
        <p id={boardsHint} className="calendar-hint">
          One owner/number per line. The number is in the board's address.
        </p>
        <textarea
          id={boardsId}
          rows={4}
          value={draft.boards}
          aria-describedby={boardsHint}
          aria-invalid={errors.boards || errors.sources ? true : undefined}
          onChange={(event) => onChange({ boards: event.target.value })}
        />
      </div>
    </>
  );
}

/**
 * One feed in the list: its summary with Edit and Revoke, or the edit form, or the revoke confirmation. Focus returns to the
 * button that opened the step when it closes, so the keyboard position is not lost.
 */
function FeedRow({
  feed,
  onSave,
  onRevoke,
}: {
  feed: CalendarFeedView;
  onSave(input: CalendarFeedInput): Promise<CalendarFeedView>;
  onRevoke(): Promise<void>;
}) {
  const [mode, setMode] = useState<"view" | "edit" | "confirm">("view");
  const [busy, setBusy] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const revokeButton = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<"edit" | "revoke" | null>(null);

  useEffect(() => {
    if (mode !== "view" || returnTo.current === null) return;
    (returnTo.current === "edit" ? editButton : revokeButton).current?.focus();
    returnTo.current = null;
  }, [mode]);

  async function confirmRevoke() {
    if (busy) return;
    setBusy(true);
    try {
      await onRevoke();
    } finally {
      setBusy(false);
    }
  }

  if (mode === "edit") {
    return (
      <li className="calendar-feed">
        <FeedEditor
          feed={feed}
          onSave={onSave}
          onClose={() => {
            returnTo.current = "edit";
            setMode("view");
          }}
        />
      </li>
    );
  }

  return (
    <li className="calendar-feed">
      <div className="calendar-feed-text">
        <h3 className="calendar-feed-label">{feed.label}</h3>
        <p className="muted">
          {sourcesText(feed)} · created <time dateTime={feed.createdAt}>{createdText(feed.createdAt)}</time>
        </p>
      </div>
      <div className="calendar-feed-actions">
        {mode === "confirm" ? (
          <>
            <button type="button" className="button danger" disabled={busy} onClick={() => void confirmRevoke()}>
              Confirm revoke<span className="sr-only"> {feed.label}</span>
            </button>
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                returnTo.current = "revoke";
                setMode("view");
              }}
            >
              Cancel<span className="sr-only"> {feed.label}</span>
            </button>
          </>
        ) : (
          <>
            <button ref={editButton} type="button" className="button" onClick={() => setMode("edit")}>
              Edit<span className="sr-only"> {feed.label}</span>
            </button>
            <button ref={revokeButton} type="button" className="button danger" onClick={() => setMode("confirm")}>
              Revoke<span className="sr-only"> {feed.label}</span>
            </button>
          </>
        )}
      </div>
    </li>
  );
}

/** The inline form that edits a feed. Save sends the same checks as create, minus the feed limit. */
function FeedEditor({
  feed,
  onSave,
  onClose,
}: {
  feed: CalendarFeedView;
  onSave(input: CalendarFeedInput): Promise<CalendarFeedView>;
  onClose(): void;
}) {
  const [draft, setDraft] = useState<FeedDraft>(() => draftOf(feed));
  const [problems, setProblems] = useState<Problems | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const fields = feedErrors(draft);
    const messages = errorMessages(fields);
    if (messages.length > 0) {
      setProblems({ fields, messages });
      return;
    }
    setBusy(true);
    setProblems(null);
    try {
      await onSave(feedInput(draft));
      onClose();
    } catch (err) {
      setProblems({ fields: {}, messages: [messageOf(err)] });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="calendar-form calendar-edit" aria-label={`Edit ${feed.label}`} noValidate onSubmit={(event) => void save(event)}>
      <Alert messages={problems?.messages ?? []} token={problems} />
      <FeedFields draft={draft} errors={problems?.fields ?? {}} onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))} />
      <div className="dialog-actions">
        <button type="button" className="button" disabled={busy} onClick={() => onClose()}>
          Cancel
        </button>
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}
