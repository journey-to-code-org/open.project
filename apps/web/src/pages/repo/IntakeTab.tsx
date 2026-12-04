// Requests tab (WP-WEB-INTAKE): the repository's GitHub issue forms, listed, and one form at a time. Submitting creates an
// ordinary issue as the signed-in person (ADR 0003). The form mirrors GitHub's issue forms; the server stays the authority.
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ApiError } from "../../api/client";
import {
  IntakeCheckError,
  listIntake,
  submitIntake,
  type IntakeAnswers,
  type IntakeCreated,
  type IntakeField,
  type IntakeList,
  type IntakeTemplateView,
} from "../../api/intake";
import { LiveRegion } from "../../components/LiveRegion";
import { visibilityConfirmFor, VisibilityWarning } from "../../components/VisibilityWarning";
import { errorText, type RepoProps } from "./shared";
import { toggleId } from "./view-model";
import "./intake.css";

export const TITLE_MAX = 200;
/** GitHub's limit for an issue title. The form's prefix and the client's title together must fit in it. */
export const ISSUE_TITLE_MAX = 256;
const INPUT_MAX = 500;
const TEXTAREA_MAX = 20000;
// The messages the server uses (packages/core/src/intake.ts, ANSWER), so the client's pre-check reads the same.
const REQUIRED = "This field is required.";
const TITLE_REQUIRED = "Enter a title.";
const NOT_LISTED = "Choose only options from the list.";
const REQUIRED_OPTION = "Check every option marked as required.";

/** The form's state: the title as typed, and an answer for each field that takes one. */
export interface IntakeFormState {
  title: string;
  answers: IntakeAnswers;
}

// ---- pure helpers (tested without the DOM) ----

/** True for a field whose answer is a list of chosen labels: checkboxes, or a dropdown that allows several. */
export function isListField(field: IntakeField): boolean {
  return field.type === "checkboxes" || (field.type === "dropdown" && field.multiple);
}

/** The default answers: the default text, or nothing chosen. Markdown fields have no answer. */
export function initialAnswers(template: IntakeTemplateView): IntakeAnswers {
  const answers: IntakeAnswers = {};
  for (const field of template.fields) {
    if (field.type === "markdown") continue;
    if (isListField(field)) answers[field.id] = [];
    else answers[field.id] = field.type === "dropdown" ? "" : field.value;
  }
  return answers;
}

export function initialState(template: IntakeTemplateView): IntakeFormState {
  return { title: "", answers: initialAnswers(template) };
}

/**
 * The checks the server makes, for the easy ones: required fields, lengths and listed options. Keyed by field id, plus
 * "title". The server's answer wins when the two disagree.
 */
export function clientErrors(template: IntakeTemplateView, state: IntakeFormState): Record<string, string> {
  const errors: Record<string, string> = {};
  const title = state.title.trim();
  if (title === "") errors.title = TITLE_REQUIRED;
  else if (title.length > TITLE_MAX) errors.title = `Use at most ${TITLE_MAX} characters for the title.`;
  else if (template.titlePrefix.length + title.length > ISSUE_TITLE_MAX) {
    errors.title = `Use at most ${ISSUE_TITLE_MAX - template.titlePrefix.length} characters for the title.`;
  }
  for (const field of template.fields) {
    if (field.type === "markdown") continue;
    const message = answerError(field, state.answers[field.id]);
    if (message !== null) errors[field.id] = message;
  }
  return errors;
}

function answerError(field: IntakeField, value: string | string[] | undefined): string | null {
  const labels = field.options.map((option) => option.label);
  if (isListField(field)) {
    const chosen = Array.isArray(value) ? value : [];
    if (chosen.some((label) => !labels.includes(label))) return NOT_LISTED;
    if (field.options.some((option) => option.required && !chosen.includes(option.label))) return REQUIRED_OPTION;
    return field.required && chosen.length === 0 ? REQUIRED : null;
  }
  // Text and a single dropdown are trimmed first, as the server trims them.
  const text = typeof value === "string" ? value.trim() : "";
  if (field.type === "dropdown") {
    if (text !== "" && !labels.includes(text)) return NOT_LISTED;
    return field.required && text === "" ? REQUIRED : null;
  }
  if (field.required && text === "") return REQUIRED;
  const max = field.type === "textarea" ? TEXTAREA_MAX : INPUT_MAX;
  return text.length > max ? `Use at most ${max} characters.` : null;
}

/**
 * The request body: the trimmed title and trimmed text answers (the server trims both), in the I0 shapes and template order. An optional field that is
 * empty is left out. A required field is sent even when empty, so the server gives the final answer.
 */
export function toSubmitBody(template: IntakeTemplateView, state: IntakeFormState): { title: string; answers: IntakeAnswers } {
  const answers: IntakeAnswers = {};
  for (const field of template.fields) {
    if (field.type === "markdown") continue;
    const value = state.answers[field.id];
    if (isListField(field)) {
      const chosen = Array.isArray(value) ? value : [];
      // In option order, whatever order the boxes were ticked in.
      const inOrder = field.options.map((option) => option.label).filter((label) => chosen.includes(label));
      if (inOrder.length > 0 || field.required) answers[field.id] = inOrder;
    } else {
      const text = typeof value === "string" ? value.trim() : "";
      if (text !== "" || field.required) answers[field.id] = text;
    }
  }
  return { title: state.title.trim(), answers };
}

/** The error for one field, read from the object's own keys only. */
export function errorFor(errors: Record<string, string>, id: string): string | undefined {
  return Object.hasOwn(errors, id) ? errors[id] : undefined;
}

/** The error messages in form order: the title first, then the fields in template order, then any other key. */
export function errorTexts(template: IntakeTemplateView, errors: Record<string, string>): string[] {
  const keys = ["title", ...template.fields.map((field) => field.id), ...Object.keys(errors)];
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const key of keys) {
    const text = errorFor(errors, key);
    if (text === undefined || seen.has(key)) continue;
    seen.add(key);
    texts.push(text);
  }
  return texts;
}

/** The per-field errors of a 400 from the server, or null when the failure carries none. */
export function serverFieldErrors(err: unknown): Record<string, string> | null {
  if (!(err instanceof IntakeCheckError)) return null;
  return Object.keys(err.errors).length > 0 ? err.errors : null;
}

/** The issue address when it is an https address. Anything else is not shown as a link. */
export function issueHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Plain-words notes for the labels and projects the server did not apply. Empty when all of them applied. */
export function skippedNotes(skipped: IntakeCreated["skipped"]): string[] {
  const notes: string[] = [];
  if (skipped.labels.length > 0) {
    notes.push(`These labels do not exist in this repository, so they were not added: ${skipped.labels.join(", ")}.`);
  }
  if (skipped.projects.length > 0) {
    notes.push(`These projects could not be found, so the request was not added to them: ${skipped.projects.join(", ")}.`);
  }
  return notes;
}

// ---- creates that outlive the form ----

/**
 * A create for one form, from the moment it is sent until the person dismisses its outcome. The registry is module-level, so
 * leaving the Requests tab mid-create does not lose the outcome, and the form cannot be sent again while its first create runs.
 * A page reload clears it, and the request may still have been made.
 */
type Session = { status: "pending"; promise: Promise<IntakeCreated> } | { status: "created"; created: IntakeCreated };
const sessions = new Map<string, Session>();

function sessionKey(owner: string, repo: string, slug: string): string {
  return `${owner}/${repo}/${slug}`;
}

/** Forgets every create the tab knows about. The tests use it between cases. */
export function resetIntakeSessions(): void {
  sessions.clear();
}

// ---- the request a send leaves behind until its outcome is known ----

/**
 * The request a send was making, kept in sessionStorage from the moment it is sent. A final answer from the server removes it.
 * An unknown outcome (a network error, a 5xx) keeps it, so the next open of the form sends the same request id, and the server
 * creates the issue at most once. While it is kept, each edit to the form updates its content (never its id), so the next open
 * shows what the person last typed.
 */
interface StoredRequest {
  requestId: string;
  title: string;
  answers: IntakeAnswers;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
/** The statuses that are final for a send: nothing was created, or the server has said what happened. A 201 is the success path. */
const FINAL_STATUSES = new Set([400, 401, 403, 404, 409, 422, 429]);

/** A new request id. A UUID where the browser has one (a secure context), otherwise a time-based id. Both fit the server's rule. */
export function newRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2).padEnd(12, "0").slice(0, 12)}`;
}

function storageKey(owner: string, repo: string, slug: string): string {
  return `open-project:intake:${owner}/${repo}/${slug}`;
}

function isStoredRequest(value: unknown): value is StoredRequest {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.requestId === "string" &&
    REQUEST_ID_PATTERN.test(record.requestId) &&
    typeof record.title === "string" &&
    typeof record.answers === "object" &&
    record.answers !== null &&
    !Array.isArray(record.answers)
  );
}

// Private browsing and blocked storage can throw on any access, so each one is guarded. Without storage the form still works.
function readStored(key: string): StoredRequest | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    return isStoredRequest(value) ? value : null;
  } catch {
    return null;
  }
}

function writeStored(key: string, value: StoredRequest): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The send still goes ahead; it just cannot be restored after a reload.
  }
}

function clearStored(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/** True when a failed send has a final answer from the server, so nothing more is coming for it. */
function isFinalFailure(err: unknown): boolean {
  return err instanceof ApiError && FINAL_STATUSES.has(err.status);
}

/** The form state a stored request restores: its title, and each answer whose field the form still has, in the field's shape. */
function restoredState(template: IntakeTemplateView, stored: StoredRequest): IntakeFormState {
  const answers = initialAnswers(template);
  for (const field of template.fields) {
    if (field.type === "markdown") continue;
    const value = Object.hasOwn(stored.answers, field.id) ? stored.answers[field.id] : undefined;
    if (isListField(field)) {
      if (Array.isArray(value) && value.every((label) => typeof label === "string")) answers[field.id] = value;
    } else if (typeof value === "string") {
      answers[field.id] = value;
    }
  }
  return { title: stored.title, answers };
}

// ---- the tab ----

export function IntakeTab({ owner, repo, info }: RepoProps) {
  const [list, setList] = useState<IntakeList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [active, setActive] = useState<IntakeTemplateView | null>(null);

  useEffect(() => {
    let alive = true;
    setList(null);
    setLoadError(null);
    listIntake(owner, repo).then(
      (found) => {
        if (alive) setList(found);
      },
      (err: unknown) => {
        if (alive) setLoadError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [owner, repo]);

  // Back returns focus to the Start button of the form it closed. Without this, focus is lost with the form.
  const startButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnTo = useRef<string | null>(null);
  useEffect(() => {
    if (active === null && returnTo.current !== null) {
      startButtons.current.get(returnTo.current)?.focus();
      returnTo.current = null;
    }
  }, [active]);

  if (active) {
    return (
      <IntakeForm
        key={active.slug}
        owner={owner}
        repo={repo}
        info={info}
        template={active}
        onBack={() => {
          returnTo.current = active.slug;
          setActive(null);
        }}
      />
    );
  }

  return (
    <div className="intake-tab">
      <div className="tab-head">
        <h2>Requests</h2>
      </div>
      <p className="muted">Each request form creates an issue in {info.nameWithOwner} under your name.</p>
      {loadError && (
        <p className="error" role="alert">
          {loadError}
        </p>
      )}
      {!list && !loadError && (
        <p className="muted" role="status">
          Loading request forms…
        </p>
      )}
      {list && <TemplateList list={list} buttons={startButtons.current} onStart={(template) => setActive(template)} />}
    </div>
  );
}

function TemplateList({
  list,
  buttons,
  onStart,
}: {
  list: IntakeList;
  buttons: Map<string, HTMLButtonElement>;
  onStart: (template: IntakeTemplateView) => void;
}) {
  return (
    <>
      {list.templates.length === 0 && (
        <p className="muted">No request forms are set up in this repository yet. Its owners add them as YAML files in .github/ISSUE_TEMPLATE.</p>
      )}
      <ul className="intake-list">
        {list.templates.map((template) => (
          <li key={template.slug} className="intake-template">
            <div className="intake-template-text">
              <h3>{template.name}</h3>
              {template.description && <p className="muted">{template.description}</p>}
            </div>
            <button
              type="button"
              className="button primary"
              ref={(el) => {
                if (el) buttons.set(template.slug, el);
                else buttons.delete(template.slug);
              }}
              onClick={() => onStart(template)}
            >
              Start<span className="sr-only"> {template.name}</span>
            </button>
          </li>
        ))}
      </ul>
      {list.skipped.length > 0 && (
        <div className="intake-skipped">
          <p>Some request forms could not be used:</p>
          <ul>
            {list.skipped.map((entry) => (
              <li key={entry.slug}>
                <code>{entry.slug}</code>: {entry.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function IntakeForm({
  owner,
  repo,
  info,
  template,
  onBack,
}: RepoProps & { template: IntakeTemplateView; onBack: () => void }) {
  const key = sessionKey(owner, repo, template.slug);
  const storeKey = storageKey(owner, repo, template.slug);
  // A send that was never answered (the page was reloaded, or the connection dropped) is still in storage. Its id is used
  // again, so the retry cannot create a second issue. Its title and answers are always restored, so resending the same content
  // is the natural step. The notice about a restored request shows only when this session has no create for the form; a create
  // that is still running shows its own state instead.
  const [stored] = useState<StoredRequest | null>(() => readStored(storeKey));
  const [restoring] = useState(() => stored !== null && !sessions.has(key));
  const [requestId, setRequestId] = useState(() => stored?.requestId ?? newRequestId());
  const [form, setForm] = useState<IntakeFormState>(() => (stored ? restoredState(template, stored) : initialState(template)));
  const [restoredNotice, setRestoredNotice] = useState(restoring);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [visibilityNeeded, setVisibilityNeeded] = useState(false);
  const [submitting, setSubmitting] = useState(() => sessions.get(key)?.status === "pending");
  const [created, setCreated] = useState<IntakeCreated | null>(() => {
    const session = sessions.get(key);
    return session?.status === "created" ? session.created : null;
  });
  const [round, setRound] = useState(0);
  const titleId = useId();
  const titleErrorId = `${titleId}-error`;
  const inFlight = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const createdRef = useRef<HTMLDivElement>(null);

  // Focus goes to the heading when the form opens and after "Submit another", and to the summary or the status line when they appear.
  useEffect(() => {
    headingRef.current?.focus();
  }, [round]);
  useEffect(() => {
    if (Object.keys(errors).length > 0) summaryRef.current?.focus();
  }, [errors]);
  useEffect(() => {
    if (created) createdRef.current?.focus();
  }, [created]);
  // A create sent before this form opened (the person left the tab and came back) reports its outcome here.
  useEffect(() => {
    const session = sessions.get(key);
    if (session?.status !== "pending") return;
    let alive = true;
    session.promise.then(
      (result) => {
        if (!alive) return;
        setSubmitting(false);
        setCreated(result);
      },
      (err: unknown) => {
        if (!alive) return;
        setSubmitting(false);
        setFormError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [key]);

  async function send(confirm: "PUBLIC" | undefined) {
    if (inFlight.current || sessions.get(key)?.status === "pending") return;
    const problems = clientErrors(template, form);
    if (Object.keys(problems).length > 0) {
      setFormError(null);
      setErrors(problems);
      return;
    }
    inFlight.current = true;
    setErrors({});
    setFormError(null);
    setSubmitting(true);
    const body = toSubmitBody(template, form);
    // Stored before the send, so a send that is never answered is still there when the form next opens. It holds the content as
    // typed, which is what a reopened form shows.
    writeStored(storeKey, { requestId, title: form.title, answers: form.answers });
    const pending = submitIntake(owner, repo, template.slug, {
      ...body,
      requestId,
      ...(confirm ? { visibilityConfirm: confirm } : {}),
    });
    sessions.set(key, { status: "pending", promise: pending });
    // The registry keeps the outcome whatever this form does: a created request is remembered, a failure is forgotten. The
    // stored request follows the same outcome: a final answer removes it, an unknown one keeps it for the retry.
    pending.then(
      (result) => {
        sessions.set(key, { status: "created", created: result });
        clearStored(storeKey);
      },
      (err: unknown) => {
        sessions.delete(key);
        if (isFinalFailure(err)) clearStored(storeKey);
      },
    );
    try {
      const result = await pending;
      setVisibilityNeeded(false);
      setRestoredNotice(false);
      setCreated(result);
    } catch (err) {
      // A final answer ends the stored request, so the notice about it goes too.
      if (isFinalFailure(err)) setRestoredNotice(false);
      // A 409 says this id was used for other content, or that issues are off. The next send is a new request; the typed content stays.
      if (err instanceof ApiError && err.status === 409) setRequestId(newRequestId());
      const fields = serverFieldErrors(err);
      if (fields) setErrors(fields);
      else if (err instanceof ApiError && err.body.gate === "visibility") setVisibilityNeeded(true);
      else setFormError(errorText(err));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  /** Applies an edit to the form. While a stored request exists, it takes the content just typed and keeps its id. */
  function edit(next: IntakeFormState) {
    setForm(next);
    const stored = readStored(storeKey);
    if (stored) writeStored(storeKey, { requestId: stored.requestId, title: next.title, answers: next.answers });
  }

  function setAnswer(id: string, value: string | string[]) {
    edit({ ...form, answers: { ...form.answers, [id]: value } });
  }

  function submitAnother() {
    sessions.delete(key);
    clearStored(storeKey);
    setCreated(null);
    setForm(initialState(template));
    setErrors({});
    setFormError(null);
    setVisibilityNeeded(false);
    setRestoredNotice(false);
    // The next request is a new one, so it gets its own id; the created issue must not answer for it.
    setRequestId(newRequestId());
    setRound((n) => n + 1);
  }

  const header = (
    <div className="tab-head">
      <h2 ref={headingRef} tabIndex={-1}>
        {template.name}
      </h2>
      <button type="button" className="button" onClick={onBack} disabled={submitting}>
        Back
      </button>
    </div>
  );

  if (created) {
    const href = issueHref(created.url);
    return (
      <div className="intake-tab">
        {header}
        <div className="intake-created" role="status" tabIndex={-1} ref={createdRef}>
          <p>
            <strong>Request created</strong>
            {". "}
            {href ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                View issue #{created.number}
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            ) : (
              `Issue #${created.number}.`
            )}
          </p>
          {created.recovered && <p className="muted">An earlier send of this request had already created this issue, so no second issue was made.</p>}
          {skippedNotes(created.skipped).map((note) => (
            <p key={note} className="muted">
              {note}
            </p>
          ))}
          <div className="dialog-actions">
            <button type="button" className="button primary" onClick={submitAnother}>
              Submit another
            </button>
          </div>
        </div>
      </div>
    );
  }

  const summary = errorTexts(template, errors);
  const titleError = errorFor(errors, "title");
  return (
    <div className="intake-tab">
      {header}
      {template.description && <p className="muted">{template.description}</p>}
      <form
        className="stack-form intake-form"
        noValidate
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void send(visibilityConfirmFor(info.visibility));
        }}
      >
        <div>
          <p className="muted">Fields marked (required) must be filled in.</p>
          {/* The status region is always in the DOM, so screen readers announce the notice when its text is added to it. The block
              wrapper keeps the empty region from taking a row of the form's grid. */}
          <div role="status">
            {restoredNotice && (
              <p className="muted">
                Your last send did not get an answer, so the request may already exist. Check the repository's issues before you send it again.
              </p>
            )}
          </div>
        </div>
        {summary.length > 0 && (
          <div className="intake-summary" role="alert" tabIndex={-1} ref={summaryRef}>
            <p className="intake-summary-title">Check the highlighted fields.</p>
            <ul>
              {summary.map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          </div>
        )}
        <div className="field">
          <label htmlFor={titleId} className="field-label">
            Title (required)
          </label>
          <div className="intake-title-row">
            {template.titlePrefix && <span className="intake-prefix">{template.titlePrefix}</span>}
            <input
              id={titleId}
              className="intake-title"
              value={form.title}
              required
              maxLength={TITLE_MAX}
              aria-invalid={titleError ? true : undefined}
              aria-describedby={titleError ? titleErrorId : undefined}
              onChange={(e) => edit({ ...form, title: e.target.value })}
            />
          </div>
          {titleError && (
            <p id={titleErrorId} className="error intake-field-error">
              {titleError}
            </p>
          )}
        </div>
        {template.fields.map((field) => (
          <IntakeFieldControl
            key={field.id}
            field={field}
            value={form.answers[field.id]}
            error={errorFor(errors, field.id)}
            onChange={(value) => setAnswer(field.id, value)}
          />
        ))}
        <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="This request" />
        {visibilityNeeded && (
          <div className="intake-confirm">
            <VisibilityWarning visibility="PUBLIC" repository={info.nameWithOwner} action="This request" />
            <div className="dialog-actions">
              <button type="button" className="button primary" disabled={submitting} onClick={() => void send("PUBLIC")}>
                Confirm and create public request
              </button>
            </div>
          </div>
        )}
        {formError && (
          <p className="error" role="alert">
            {formError}
          </p>
        )}
        <LiveRegion message={submitting ? "Creating request…" : null} />
        <div className="dialog-actions">
          <button type="submit" className="button primary" disabled={submitting}>
            {submitting ? "Creating…" : info.visibility === "PUBLIC" ? "Create public request" : "Create request"}
          </button>
        </div>
      </form>
    </div>
  );
}

function IntakeGuidance({ text }: { text: string }) {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");
  if (paragraphs.length === 0) return null;
  return (
    <div className="intake-guidance">
      {paragraphs.map((paragraph, index) => (
        <p key={index}>{paragraph}</p>
      ))}
    </div>
  );
}

function IntakeFieldControl({
  field,
  value,
  error,
  onChange,
}: {
  field: IntakeField;
  value: string | string[] | undefined;
  error: string | undefined;
  onChange: (next: string | string[]) => void;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  if (field.type === "markdown") return <IntakeGuidance text={field.value} />;

  const label = field.required ? `${field.label} (required)` : field.label;
  const describedBy =
    [field.description ? hintId : null, error ? errorId : null].filter((part): part is string => part !== null).join(" ") || undefined;
  const hint = field.description ? (
    <p id={hintId} className="intake-hint">
      {field.description}
    </p>
  ) : null;
  const errorNode = error ? (
    <p id={errorId} className="error intake-field-error">
      {error}
    </p>
  ) : null;
  const invalid = error ? true : undefined;

  if (isListField(field)) {
    const chosen = Array.isArray(value) ? value : [];
    return (
      <fieldset className="intake-checks" aria-describedby={describedBy}>
        <legend className="field-label">{label}</legend>
        {hint}
        {field.options.map((option, index) => (
          <label key={`${index}-${option.label}`} className="check">
            <input
              type="checkbox"
              value={option.label}
              checked={chosen.includes(option.label)}
              onChange={() => onChange(toggleId(chosen, option.label))}
            />
            <span>{option.required ? `${option.label} (required)` : option.label}</span>
          </label>
        ))}
        {errorNode}
      </fieldset>
    );
  }

  const text = typeof value === "string" ? value : "";
  if (field.type === "dropdown") {
    return (
      <div className="field">
        <label htmlFor={id} className="field-label">
          {label}
        </label>
        {hint}
        <select
          id={id}
          value={text}
          required={field.required}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">Choose one</option>
          {field.options.map((option, index) => (
            <option key={`${index}-${option.label}`} value={option.label}>
              {option.label}
            </option>
          ))}
        </select>
        {errorNode}
      </div>
    );
  }

  return (
    <div className="field">
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      {hint}
      {field.type === "textarea" ? (
        <textarea
          id={id}
          rows={6}
          value={text}
          placeholder={field.placeholder || undefined}
          required={field.required}
          maxLength={TEXTAREA_MAX}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input
          id={id}
          type="text"
          value={text}
          placeholder={field.placeholder || undefined}
          required={field.required}
          maxLength={INPUT_MAX}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {errorNode}
    </div>
  );
}
