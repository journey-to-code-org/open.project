import { calendarDay, isPastDay } from "../../dates";
import type { MilestoneInfo } from "@open-project/core";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../../api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { useLiveInvalidation } from "../../live";
import { formatRoute } from "../../router";
import { errorText, Notice, PlainText, type RepoProps } from "./shared";
import {
  dueDateInput,
  formatIssueFilter,
  invalidates,
  isValidDueDate,
  milestoneForm,
  milestonePatch,
  milestoneProgress,
  publicWriteDecision,
  writesAllowed,
  type MilestoneForm,
} from "./view-model";

type StateFilter = "OPEN" | "CLOSED" | "ALL";

/**
 * Milestones (WP-WEB-REPO): read through GraphQL, written through REST as the person (D15). Due dates are
 * entered as YYYY-MM-DD and sent as midnight UTC. On a repository whose REPO_GATES entry denies milestone
 * writes (potomac-hq, D24 and D40) the list is read-only; the server refuses those writes too.
 */
export function MilestonesTab({ owner, repo, info }: RepoProps) {
  const [state, setState] = useState<StateFilter>("OPEN");
  const [list, setList] = useState<MilestoneInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<MilestoneInfo | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const stateId = useId();
  const canWrite = writesAllowed(info.denyWrites, "milestones");

  const load = useCallback(async () => {
    try {
      setList((await api.milestones(owner, repo, state)).milestones);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [owner, repo, state]);

  useEffect(() => {
    setList(null);
    void load();
  }, [load]);

  useLiveInvalidation({ kind: "repo", owner, repo }, (m) => {
    if (invalidates(m.kind, "milestones")) void load();
  });

  const done = async (message: string) => {
    setEditing(null);
    await load();
    setAnnounce(message);
  };

  return (
    <div className="milestones-tab">
      <div className="tab-head">
        <h2>Milestones</h2>
        {canWrite && !creating && (
          <button type="button" className="button primary" onClick={() => setCreating(true)}>
            New milestone
          </button>
        )}
      </div>
      {!canWrite && (
        <Notice>Milestone changes are turned off for {info.nameWithOwner} by its release configuration. The list is read-only here.</Notice>
      )}
      <div className="field filter-inline">
        <label htmlFor={stateId} className="field-label">
          Show
        </label>
        <select id={stateId} value={state} onChange={(e) => setState(e.target.value as StateFilter)}>
          <option value="OPEN">Open milestones</option>
          <option value="CLOSED">Closed milestones</option>
          <option value="ALL">All milestones</option>
        </select>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={announce} />
      {canWrite && creating && (
        <MilestoneEditor
          owner={owner}
          repo={repo}
          info={info}
          milestone={null}
          onCancel={() => setCreating(false)}
          onDone={(t) => {
            setCreating(false);
            void done(`Milestone ${t} created`);
          }}
        />
      )}
      {list === null && !error && <p className="muted">Loading milestones…</p>}
      {list && list.length === 0 && <p className="muted">{state === "OPEN" ? "No open milestones. A milestone groups issues under a goal with an optional due date." : "No milestones here."}</p>}
      {list && list.length > 0 && (
        <ul className="milestone-list">
          {list.map((m) => {
            const progress = milestoneProgress(m);
            const issuesHref = `${formatRoute({ name: "repo", owner, repo, tab: "issues" })}?${formatIssueFilter({
              state: "all",
              label: null,
              milestone: m.number,
              assignee: null,
            })}`;
            return (
              <li key={m.id} className="milestone-row card">
                {editing === m.number ? (
                  <MilestoneEditor
                    owner={owner}
                    repo={repo}
                    info={info}
                    milestone={m}
                    onCancel={() => setEditing(null)}
                    onDone={(t) => void done(`Milestone ${t} saved`)}
                  />
                ) : (
                  <>
                    <h3 className="milestone-title">
                      {m.title} {m.state === "CLOSED" && <span className="pill">closed</span>}
                    </h3>
                    <p className="muted">
                      {m.dueOn ? `Due ${calendarDay(m.dueOn)}` : "No due date"}
                      {m.dueOn && m.state === "OPEN" && isPastDay(m.dueOn) && <span className="pill overdue">Overdue</span>}
                    </p>
                    {progress ? (
                      <p>
                        <progress max={100} value={progress.percent} aria-label={`${m.title} progress`} /> {progress.text}
                      </p>
                    ) : (
                      <p className="muted">No issues yet.</p>
                    )}
                    {m.description && <PlainText text={m.description} />}
                    <p className="row-actions">
                      {info.hasIssuesEnabled && <a href={issuesHref}>Issues in this milestone</a>}
                      {canWrite && (
                        <>
                          <button type="button" className="button" onClick={() => setEditing(m.number)} aria-label={`Edit milestone ${m.title}`}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="button danger"
                            onClick={() => {
                              setDeleteError(null);
                              setDeleting(m);
                            }}
                            aria-label={`Delete milestone ${m.title}`}
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </p>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog
        open={deleting !== null}
        title={deleting ? `Delete milestone ${deleting.title}?` : "Delete milestone?"}
        description="Issues in this milestone keep their content but lose the milestone. This cannot be undone here."
        confirmLabel="Delete milestone"
        tone="danger"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          setDeleteBusy(true);
          setDeleteError(null);
          try {
            await api.deleteMilestone(owner, repo, deleting.number);
            const title = deleting.title;
            setDeleting(null);
            await done(`Milestone ${title} deleted`);
          } catch (err) {
            setDeleteError(errorText(err));
          } finally {
            setDeleteBusy(false);
          }
        }}
      />
    </div>
  );
}

function MilestoneEditor({
  owner,
  repo,
  info,
  milestone,
  onCancel,
  onDone,
}: RepoProps & { milestone: MilestoneInfo | null; onCancel?: () => void; onDone: (title: string) => void }) {
  const ids = { title: useId(), description: useId(), due: useId(), state: useId(), hint: useId() };
  const [form, setForm] = useState<MilestoneForm>(() => milestoneForm(milestone));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decision = publicWriteDecision(info.visibility);
  const set = (next: Partial<MilestoneForm>) => setForm((f) => ({ ...f, ...next }));
  const dateOk = isValidDueDate(form.dueOn);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !decision.canConfirm) return;
    if (!form.title.trim()) return setError("Give the milestone a title.");
    if (!dateOk) return setError("The due date must be a real date in YYYY-MM-DD form.");
    setBusy(true);
    setError(null);
    const confirm = decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {};
    try {
      if (milestone) {
        const patch = milestonePatch(milestone, form);
        if (!patch) {
          onCancel?.();
          return;
        }
        await api.updateMilestone(owner, repo, milestone.number, { ...patch, ...confirm });
      } else {
        await api.createMilestone(owner, repo, {
          title: form.title.trim(),
          ...(form.description ? { description: form.description } : {}),
          ...(form.dueOn ? { dueOn: form.dueOn } : {}),
          ...confirm,
        });
        setForm(milestoneForm(null));
      }
      onDone(form.title.trim());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="milestone-form stack-form" onSubmit={submit} aria-label={milestone ? `Edit milestone ${milestone.title}` : "New milestone"}>
      {!milestone && <h3>New milestone</h3>}
      <div className="field">
        <label htmlFor={ids.title} className="field-label">
          Title
        </label>
        <input id={ids.title} value={form.title} autoFocus={!milestone} maxLength={256} required onChange={(e) => set({ title: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor={ids.due} className="field-label">
          Due date (optional)
        </label>
        <input
          id={ids.due}
          type="date"
          value={form.dueOn}
          aria-describedby={ids.hint}
          aria-invalid={!dateOk}
          onChange={(e) => set({ dueOn: e.target.value })}
        />
        <span id={ids.hint} className="muted small">
          {milestone?.dueOn ? "Clear the field to remove the date." : ""}
        </span>
      </div>
      <div className="field">
        <label htmlFor={ids.description} className="field-label">
          Description
        </label>
        <textarea id={ids.description} value={form.description} rows={3} maxLength={1000} onChange={(e) => set({ description: e.target.value })} />
      </div>
      {milestone && (
        <div className="field">
          <label htmlFor={ids.state} className="field-label">
            State
          </label>
          <select id={ids.state} value={form.state} onChange={(e) => set({ state: e.target.value as MilestoneForm["state"] })}>
            <option value="open">Open</option>
            <option value="closed">Closed</option>
          </select>
        </div>
      )}
      <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action={milestone ? "The milestone change" : "The new milestone"} />
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        {onCancel && (
          <button type="button" className="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
        <button type="submit" className="button primary" disabled={busy || !decision.canConfirm}>
          {busy ? "Saving…" : milestone ? "Save milestone" : "Create milestone"}
        </button>
      </div>
    </form>
  );
}
