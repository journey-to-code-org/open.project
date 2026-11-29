import type { Actor, CommentInfo, IssueDetail, Label, MilestoneInfo, ProjectSummary } from "@open-project/core";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../../api";
import type { RepoWithPolicy } from "../../api/repos";
import { AssigneePicker } from "../../components/AssigneePicker";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LabelChip } from "../../components/LabelChip";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { useLiveInvalidation } from "../../live";
import { Markdown } from "../../markdown/Markdown";
import { formatRoute, type Route } from "../../router";
import { useLabelsAndMilestones } from "./IssuesTab";
import { errorText, shortDate, usePublicConfirm } from "./shared";
import { idSetKey, invalidates, parseIssueNumber, publicWriteDecision, sameIdSet, subIssueProgress, toggleId } from "./view-model";
import "./repo.css";

type IssueRoute = Extract<Route, { name: "issue" }>;

interface Ctx {
  owner: string;
  repo: string;
  number: number;
  info: RepoWithPolicy;
  issue: IssueDetail;
  /** The repository's labels and open milestones, for the editors. */
  labels: Label[];
  milestones: MilestoneInfo[];
  metaError: string | null;
  /** Re-reads the issue after a write, and announces `message`. */
  refresh: (message: string) => Promise<void>;
}

/** Issue page (WP-WEB-REPO): body, labels, milestone, assignees, sub-issues, comments, close and reopen, add to board. */
export function IssuePage({ route }: { route: IssueRoute }) {
  const { owner, repo, number } = route;
  const [info, setInfo] = useState<RepoWithPolicy | null>(null);
  const [issue, setIssue] = useState<IssueDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const meta = useLabelsAndMilestones(owner, repo, "OPEN");

  const loadIssue = useCallback(async () => {
    const found = await api.getIssue(owner, repo, number);
    setIssue(found);
    return found;
  }, [owner, repo, number]);

  useEffect(() => {
    let alive = true;
    setInfo(null);
    setIssue(null);
    setError(null);
    Promise.all([api.getRepo(owner, repo), api.getIssue(owner, repo, number)]).then(
      ([r, i]) => {
        if (!alive) return;
        setInfo(r);
        setIssue(i);
      },
      (err: unknown) => {
        if (alive) setError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [owner, repo, number]);

  useLiveInvalidation({ kind: "repo", owner, repo }, (m) => {
    if (!invalidates(m.kind, "issue")) return;
    // Another issue's change carries its own node id; skip it. Null node ids and reconnects refetch.
    if ("nodeId" in m && m.nodeId && issue && m.nodeId !== issue.id && !issue.subIssues.some((s) => s.id === m.nodeId)) return;
    loadIssue().catch(() => undefined);
  });

  const refresh = async (message: string) => {
    try {
      await loadIssue();
      setAnnounce(message);
    } catch (err) {
      setError(errorText(err));
    }
  };

  if (error && !issue) {
    return (
      <section>
        <h1>
          Issue #{number} in {owner}/{repo}
        </h1>
        <p className="error" role="alert">
          {error}
        </p>
      </section>
    );
  }
  if (!info || !issue) {
    return (
      <section>
        <h1>
          Issue #{number} in {owner}/{repo}
        </h1>
        <p className="muted" role="status">
          Loading issue…
        </p>
      </section>
    );
  }

  const ctx: Ctx = { owner, repo, number, info, issue, labels: meta.labels, milestones: meta.milestones, metaError: meta.error, refresh };
  return (
    <article className="issue-page">
      <p className="crumbs">
        <a href={formatRoute({ name: "repo", owner, repo, tab: "issues" })}>{info.nameWithOwner} issues</a>
        {issue.parent && (
          <>
            {" "}
            · sub-issue of{" "}
            <a href={formatRoute({ name: "issue", owner, repo, number: issue.parent.number })}>
              {issue.parent.title} #{issue.parent.number}
            </a>
          </>
        )}
      </p>
      <h1 className="page-title">
        {issue.title} <span className="muted">#{issue.number}</span>
      </h1>
      <p className="issue-byline">
        <span className={`state-pill ${issue.state.toLowerCase()}`}>{issue.state === "OPEN" ? "Open" : "Closed"}</span>
        <span className="muted">
          {issue.author ? `Opened by @${issue.author}` : "Opened by a deleted account"} · updated {shortDate(issue.updatedAt)}
        </span>
        <a href={issue.url} target="_blank" rel="noopener noreferrer">
          Open on GitHub
        </a>
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={announce} />
      <div className="issue-layout">
        <div className="issue-main">
          <TitleBody {...ctx} />
          <SubIssues {...ctx} />
          <Comments {...ctx} />
        </div>
        <aside className="issue-side" aria-label="Issue details">
          <StateToggle {...ctx} />
          <LabelsEditor {...ctx} />
          <MilestoneEditor {...ctx} />
          <AssigneesEditor {...ctx} />
          <AddToBoard {...ctx} />
        </aside>
      </div>
    </article>
  );
}

/** The submit button text and state for an inline form on a public repository. */
function useWriteButton(info: RepoWithPolicy) {
  const decision = publicWriteDecision(info.visibility);
  return { decision, disabled: !decision.canConfirm };
}

function FormError({ error }: { error: string | null }) {
  return error ? (
    <p className="error" role="alert">
      {error}
    </p>
  ) : null;
}

function TitleBody({ owner, repo, number, info, issue, refresh }: Ctx) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(issue.title);
  const [body, setBody] = useState(issue.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { title: useId(), body: useId() };
  const { decision, disabled } = useWriteButton(info);

  if (!editing) {
    return (
      <section className="issue-section" aria-label="Description">
        <div className={issue.body.trim() ? "issue-body" : undefined}>
          <Markdown text={issue.body} />
        </div>
        <button
          type="button"
          className="button"
          onClick={() => {
            setTitle(issue.title);
            setBody(issue.body);
            setError(null);
            setEditing(true);
          }}
        >
          Edit title and description
        </button>
      </section>
    );
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || disabled) return;
    if (!title.trim()) return setError("The title cannot be empty.");
    if (title.trim() === issue.title && body === issue.body) return setEditing(false);
    setBusy(true);
    setError(null);
    try {
      await api.updateIssue(owner, repo, number, {
        ...(title.trim() !== issue.title ? { title: title.trim() } : {}),
        ...(body !== issue.body ? { body } : {}),
        ...(decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {}),
      });
      setEditing(false);
      await refresh("Issue saved");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="issue-section stack-form" onSubmit={save} aria-label="Edit title and description">
      <div className="field">
        <label htmlFor={ids.title} className="field-label">
          Title
        </label>
        <input id={ids.title} value={title} maxLength={256} required onChange={(e) => setTitle(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor={ids.body} className="field-label">
          Description
        </label>
        <textarea id={ids.body} value={body} rows={8} maxLength={65536} onChange={(e) => setBody(e.target.value)} />
      </div>
      <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="The new title and description" />
      <FormError error={error} />
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => setEditing(false)} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="button primary" disabled={busy || disabled}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

function StateToggle({ owner, repo, number, info, issue, refresh }: Ctx) {
  const { write, dialog } = usePublicConfirm(info);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closing = issue.state === "OPEN";
  const action = closing ? "Close issue" : "Reopen issue";

  return (
    <section className="side-section" aria-label="State">
      <button
        type="button"
        className="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await write(
              action,
              (visibilityConfirm) => api.updateIssue(owner, repo, number, { state: closing ? "CLOSED" : "OPEN", ...(visibilityConfirm ? { visibilityConfirm } : {}) }),
              () => void refresh(closing ? "Issue closed" : "Issue reopened"),
            );
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {action}
      </button>
      <FormError error={error} />
      {dialog}
    </section>
  );
}

function LabelsEditor({ owner, repo, number, info, issue, labels, metaError: loadError, refresh }: Ctx) {
  const current = issue.labels.map((l) => l.id);
  const [chosen, setChosen] = useState<string[]>(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { decision, disabled } = useWriteButton(info);
  const changed = !sameIdSet(chosen, current);
  // Reset only when GitHub's label set changes, not on every re-read, so unsaved ticks survive a refresh.
  const serverKey = idSetKey(current);
  useEffect(() => setChosen(issue.labels.map((l) => l.id)), [serverKey]);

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
          // The list replaces the issue's label set.
          await api.updateIssue(owner, repo, number, { labelIds: chosen, ...(decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {}) });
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
      {changed && <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="The label change" />}
      <FormError error={error} />
      <button type="submit" className="button" disabled={busy || disabled || !changed}>
        {busy ? "Saving…" : "Save labels"}
      </button>
    </form>
  );
}

function MilestoneEditor({ owner, repo, number, info, issue, milestones, refresh }: Ctx) {
  const currentNumber = issue.milestone?.number ?? null;
  const currentId = milestones.find((m) => m.number === currentNumber)?.id ?? (currentNumber === null ? "" : `#${currentNumber}`);
  const [chosen, setChosen] = useState<string>(currentId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectId = useId();
  const { decision, disabled } = useWriteButton(info);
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
          await api.updateIssue(owner, repo, number, {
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
        {currentId.startsWith("#") && issue.milestone && <option value={currentId}>{issue.milestone.title} (closed)</option>}
        {milestones.map((m) => (
          <option key={m.id} value={m.id}>
            {m.title}
          </option>
        ))}
      </select>
      {changed && <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="The milestone change" />}
      <FormError error={error} />
      <button type="submit" className="button" disabled={busy || disabled || !changed}>
        {busy ? "Saving…" : "Save milestone"}
      </button>
    </form>
  );
}

function AssigneesEditor({ owner, repo, number, info, issue, refresh }: Ctx) {
  const [chosen, setChosen] = useState<Actor[]>(issue.assignees);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { decision, disabled } = useWriteButton(info);
  // Reset only when GitHub's assignee set changes, not on every re-read, so unsaved picks survive a refresh.
  const serverKey = idSetKey(issue.assignees.map((a) => a.id));
  useEffect(() => setChosen(issue.assignees), [serverKey]);
  const changed = !sameIdSet(
    chosen.map((a) => a.id),
    issue.assignees.map((a) => a.id),
  );

  return (
    <form
      className="side-section"
      aria-label="Assignees"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || disabled || !changed) return;
        setBusy(true);
        setError(null);
        try {
          await api.setIssueAssignees(
            owner,
            repo,
            number,
            chosen.map((a) => a.id),
            issue.assignees.map((a) => a.id),
            decision.visibilityConfirm,
          );
          await refresh("Assignees saved");
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <AssigneePicker label="Assignees" value={chosen} onChange={setChosen} search={async (q) => (await api.repoAssignees(owner, repo, q)).members} disabled={busy} />
      {changed && <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="The assignee change" />}
      <FormError error={error} />
      <button type="submit" className="button" disabled={busy || disabled || !changed}>
        {busy ? "Saving…" : "Save assignees"}
      </button>
    </form>
  );
}

function SubIssues({ owner, repo, number, info, issue, refresh }: Ctx) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ id: string; number: number; title: string } | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const inputId = useId();
  const { decision, disabled } = useWriteButton(info);
  const progress = subIssueProgress(issue.subIssuesCompleted, issue.subIssuesTotal);

  async function add(event: FormEvent) {
    event.preventDefault();
    if (busy || disabled) return;
    const n = parseIssueNumber(text);
    if (n === null) return setError("Enter an issue number from this repository, such as 12.");
    if (n === number) return setError("An issue cannot be its own sub-issue.");
    setBusy(true);
    setError(null);
    try {
      const sub = await api.getIssue(owner, repo, n);
      await api.addSubIssue(owner, repo, number, sub.id, decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {});
      setText("");
      await refresh(`Issue #${n} added as a sub-issue`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="issue-section" aria-labelledby={`${inputId}-h`}>
      <h2 id={`${inputId}-h`}>Sub-issues</h2>
      {progress ? (
        <p>
          <progress max={issue.subIssuesTotal} value={issue.subIssuesCompleted} aria-label="Sub-issues completed" /> {progress}
        </p>
      ) : (
        <p className="muted">No sub-issues.</p>
      )}
      {issue.subIssues.length > 0 && (
        <ul className="sub-issue-list">
          {issue.subIssues.map((s) => (
            <li key={s.id}>
              <span className={`state-pill ${s.state.toLowerCase()}`}>{s.state === "OPEN" ? "Open" : "Closed"}</span>{" "}
              <a href={formatRoute({ name: "issue", owner, repo, number: s.number })}>
                {s.title} <span className="muted">#{s.number}</span>
              </a>{" "}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setRemoveError(null);
                  setRemoving({ id: s.id, number: s.number, title: s.title });
                }}
                aria-label={`Remove sub-issue #${s.number}`}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {issue.subIssuesTotal > issue.subIssues.length && (
        <p className="muted small">Showing {issue.subIssues.length} of {issue.subIssuesTotal}. The rest are on GitHub.</p>
      )}
      <form className="stack-form" onSubmit={add}>
        <label htmlFor={inputId} className="field-label">
          Add a sub-issue by number
        </label>
        <div className="inline-form">
          <input id={inputId} value={text} inputMode="numeric" maxLength={11} onChange={(e) => setText(e.target.value)} />
          <button type="submit" className="button" disabled={busy || disabled || !text.trim()}>
            {busy ? "Adding…" : "Add sub-issue"}
          </button>
        </div>
        {text.trim() && <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="Adding a sub-issue" />}
        <FormError error={error} />
      </form>
      <ConfirmDialog
        open={removing !== null}
        title="Remove sub-issue?"
        description={removing ? `#${removing.number} ${removing.title} stays open as its own issue; it is only removed from this issue.` : ""}
        confirmLabel="Remove sub-issue"
        tone="danger"
        busy={busy}
        error={removeError}
        onCancel={() => setRemoving(null)}
        onConfirm={async () => {
          if (!removing) return;
          setBusy(true);
          setRemoveError(null);
          try {
            await api.removeSubIssue(owner, repo, number, removing.id);
            const n = removing.number;
            setRemoving(null);
            await refresh(`Sub-issue #${n} removed`);
          } catch (err) {
            setRemoveError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      />
    </section>
  );
}

function Comments({ owner, repo, number, info, issue }: Ctx) {
  const [comments, setComments] = useState<CommentInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const inputId = useId();
  const { decision, disabled } = useWriteButton(info);

  useEffect(() => {
    let alive = true;
    api.issueComments(owner, repo, number).then(
      (r) => {
        if (alive) setComments(r.comments);
      },
      (err: unknown) => {
        if (alive) setLoadError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
    // Reload when the issue is re-read (after a live invalidation or a write).
  }, [owner, repo, number, issue]);

  return (
    <section className="issue-section" aria-labelledby={`${inputId}-h`}>
      <h2 id={`${inputId}-h`}>Comments</h2>
      {loadError && <p className="error">{loadError}</p>}
      {comments && comments.length === 0 && <p className="muted">No comments yet.</p>}
      {comments && (
        <ol className="comment-list">
          {comments.map((c) => (
            <li key={c.id} className="comment">
              <p className="comment-head">
                <b>{c.author ? `@${c.author}` : "Deleted account"}</b> <span className="muted">{shortDate(c.createdAt)}</span>
              </p>
              <Markdown text={c.body} />
            </li>
          ))}
        </ol>
      )}
      <form
        className="stack-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || disabled) return;
          if (!text.trim()) return setError("Write a comment first.");
          setBusy(true);
          setError(null);
          try {
            const added = await api.addIssueComment(owner, repo, number, text, decision.visibilityConfirm);
            setComments((prev) => [...(prev ?? []), added]);
            setText("");
            setAnnounce("Comment added");
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label htmlFor={inputId} className="field-label">
          Add a comment
        </label>
        <textarea id={inputId} value={text} rows={4} maxLength={65536} onChange={(e) => setText(e.target.value)} />
        <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="Your comment" />
        <FormError error={error} />
        <LiveRegion message={announce} />
        <button type="submit" className="button primary" disabled={busy || disabled}>
          {busy ? "Posting…" : info.visibility === "PUBLIC" ? "Post public comment" : "Comment"}
        </button>
      </form>
    </section>
  );
}

/** Lists the owner's projects and adds this issue to one (addItem through the issue's node id). */
function AddToBoard({ owner, issue, refresh }: Ctx) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectId = useId();
  const onBoards = new Set(issue.projectItems.map((p) => p.projectId));

  useEffect(() => {
    let alive = true;
    api.listProjects(owner).then(
      (r) => {
        if (alive) setProjects(r.projects.filter((p) => !p.closed));
      },
      (err: unknown) => {
        if (alive) setError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [owner]);

  const available = (projects ?? []).filter((p) => !onBoards.has(p.id));

  return (
    <form
      className="side-section"
      aria-label="Project boards"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !chosen) return;
        setBusy(true);
        setError(null);
        try {
          await api.addItem(chosen, issue.id);
          const title = projects?.find((p) => p.id === chosen)?.title ?? "the board";
          setChosen("");
          await refresh(`Added to ${title}`);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <span className="side-label">Project boards</span>
      {issue.projectItems.length > 0 ? (
        <ul className="plain-list">
          {issue.projectItems.map((p) => (
            <li key={p.id}>{p.projectTitle}</li>
          ))}
        </ul>
      ) : (
        <p className="muted">Not on a board.</p>
      )}
      {projects && available.length > 0 && (
        <>
          <label htmlFor={selectId} className="field-label">
            Add to board
          </label>
          <select id={selectId} value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="">Choose a board</option>
            {available.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} #{p.number}
              </option>
            ))}
          </select>
          <button type="submit" className="button" disabled={busy || !chosen}>
            {busy ? "Adding…" : "Add to board"}
          </button>
        </>
      )}
      <FormError error={error} />
    </form>
  );
}
