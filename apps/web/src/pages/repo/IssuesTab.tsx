import type { Actor, IssueSummary, Label, MilestoneInfo } from "@open-project/core";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as api from "../../api";
import { AssigneePicker } from "../../components/AssigneePicker";
import { Dialog } from "../../components/Dialog";
import { LabelChip } from "../../components/LabelChip";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { useLiveInvalidation } from "../../live";
import { formatRoute, keepIfSame, watchHashQuery } from "../../router";
import { errorText, shortDate, type RepoProps } from "./shared";
import {
  formatIssueFilter,
  hashQuery,
  invalidates,
  issueFilterToApi,
  parseIssueFilter,
  parseIssueNumber,
  publicWriteDecision,
  toggleId,
  type IssueListFilter,
} from "./view-model";

/** Labels and milestones of a repository, for filters and pickers. Reloads when `reloadKey` changes. */
export function useLabelsAndMilestones(owner: string, repo: string, milestoneState: "OPEN" | "ALL" = "ALL", reloadKey = 0) {
  const [labels, setLabels] = useState<Label[]>([]);
  const [milestones, setMilestones] = useState<MilestoneInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    Promise.all([api.labels(owner, repo), api.milestones(owner, repo, milestoneState)]).then(
      ([l, m]) => {
        if (!alive) return;
        setLabels(l.labels);
        setMilestones(m.milestones);
        setError(null);
      },
      (err: unknown) => {
        if (alive) setError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [owner, repo, milestoneState, reloadKey]);
  return { labels, milestones, error };
}

/** Keeps the filter in the hash query without a hashchange, so the page does not remount (DESIGN.md 3.5). */
function writeFilterToUrl(filter: IssueListFilter): void {
  const base = location.hash.split("?")[0] ?? "";
  const text = formatIssueFilter(filter);
  history.replaceState(history.state, "", `${location.pathname}${location.search}${base}${text ? `?${text}` : ""}`);
}

export function IssuesTab({ owner, repo, info }: RepoProps) {
  const [filter, setFilter] = useState<IssueListFilter>(() => parseIssueFilter(hashQuery(location.hash)));
  const [items, setItems] = useState<IssueSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [reload, setReload] = useState(0);
  const seq = useRef(0);
  const meta = useLabelsAndMilestones(owner, repo, "ALL", reload);

  // A link that changes only the query (the plain Issues tab, "Issues in this milestone") does not remount
  // this tab, so the filter is read from the address again.
  useEffect(
    () =>
      watchHashQuery(
        (hash) => parseIssueFilter(hashQuery(hash)),
        (next) => setFilter((previous) => keepIfSame(previous, next, formatIssueFilter)),
      ),
    [],
  );

  const load = useCallback(
    async (f: IssueListFilter, after: string | null) => {
      const mine = ++seq.current;
      setLoading(true);
      setError(null);
      try {
        const page = await api.listIssues(owner, repo, issueFilterToApi(f, after));
        if (mine !== seq.current) return;
        setItems((prev) => (after ? [...prev, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setAnnounce(after ? `${page.items.length} more issues loaded` : `${page.items.length} issues shown`);
      } catch (err) {
        if (mine === seq.current) setError(errorText(err));
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [owner, repo],
  );

  useEffect(() => {
    void load(filter, null);
  }, [filter, load, reload]);

  useLiveInvalidation({ kind: "repo", owner, repo }, (m) => {
    if (invalidates(m.kind, "issues")) setReload((n) => n + 1);
  });

  const update = (next: Partial<IssueListFilter>) => {
    const f = { ...filter, ...next };
    writeFilterToUrl(f);
    setFilter(f);
  };

  return (
    <div className="issues-tab">
      <div className="tab-head">
        <h2>Issues</h2>
        <button type="button" className="button primary" onClick={() => setCreating(true)}>
          New issue
        </button>
      </div>
      <IssueFilters filter={filter} labels={meta.labels} milestones={meta.milestones} onChange={update} />
      {meta.error && <p className="error">Filters could not load: {meta.error}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <LiveRegion message={loading ? "Loading issues…" : announce} />
      {!loading && items.length === 0 && !error && <p className="muted">No issues match these filters.</p>}
      <ul className="issue-list">
        {items.map((issue) => (
          <li key={issue.id} className="issue-row">
            <span className={`state-pill ${issue.state.toLowerCase()}`}>{issue.state === "OPEN" ? "Open" : "Closed"}</span>
            <a href={formatRoute({ name: "issue", owner, repo, number: issue.number })} className="issue-title">
              {issue.title} <span className="muted">#{issue.number}</span>
            </a>
            <span className="issue-meta">
              {issue.labels.map((l) => (
                <LabelChip key={l.id} name={l.name} color={l.color} />
              ))}
              {issue.milestone && <span className="pill">{issue.milestone.title}</span>}
              {issue.assignees.length > 0 && <span className="muted">{issue.assignees.map((a) => `@${a.login}`).join(", ")}</span>}
              <span className="muted small">updated {shortDate(issue.updatedAt)}</span>
            </span>
          </li>
        ))}
      </ul>
      {cursor && (
        <button type="button" className="button" disabled={loading} onClick={() => void load(filter, cursor)}>
          {loading ? "Loading…" : "Load more issues"}
        </button>
      )}
      <CreateIssueDialog
        open={creating}
        owner={owner}
        repo={repo}
        info={info}
        labels={meta.labels}
        milestones={meta.milestones.filter((m) => m.state === "OPEN")}
        onClose={() => setCreating(false)}
        onCreated={(number) => {
          setCreating(false);
          location.hash = formatRoute({ name: "issue", owner, repo, number });
        }}
      />
    </div>
  );
}

function IssueFilters({
  filter,
  labels,
  milestones,
  onChange,
}: {
  filter: IssueListFilter;
  labels: Label[];
  milestones: MilestoneInfo[];
  onChange: (next: Partial<IssueListFilter>) => void;
}) {
  const ids = { state: useId(), label: useId(), milestone: useId(), assignee: useId() };
  const [assignee, setAssignee] = useState(filter.assignee ?? "");
  useEffect(() => setAssignee(filter.assignee ?? ""), [filter.assignee]);

  return (
    <form
      className="filter-bar"
      aria-label="Issue filters"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        const login = assignee.trim().replace(/^@/, "");
        onChange({ assignee: login || null });
      }}
    >
      <div className="field">
        <label htmlFor={ids.state} className="field-label">
          State
        </label>
        <select id={ids.state} value={filter.state} onChange={(e) => onChange({ state: e.target.value as IssueListFilter["state"] })}>
          <option value="open">Open</option>
          <option value="closed">Closed</option>
          <option value="all">All</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor={ids.label} className="field-label">
          Label
        </label>
        <select id={ids.label} value={filter.label ?? ""} onChange={(e) => onChange({ label: e.target.value || null })}>
          <option value="">Any label</option>
          {filter.label && !labels.some((l) => l.name === filter.label) && <option value={filter.label}>{filter.label}</option>}
          {labels.map((l) => (
            <option key={l.id} value={l.name}>
              {l.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={ids.milestone} className="field-label">
          Milestone
        </label>
        <select
          id={ids.milestone}
          value={filter.milestone === null ? "" : String(filter.milestone)}
          onChange={(e) => onChange({ milestone: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="">Any milestone</option>
          {filter.milestone !== null && !milestones.some((m) => m.number === filter.milestone) && (
            <option value={String(filter.milestone)}>Milestone {filter.milestone}</option>
          )}
          {milestones.map((m) => (
            <option key={m.id} value={String(m.number)}>
              {m.title}
              {m.state === "CLOSED" ? " (closed)" : ""}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={ids.assignee} className="field-label">
          Assignee
        </label>
        <div className="inline-form">
          <input id={ids.assignee} value={assignee} maxLength={40} placeholder="GitHub login" autoComplete="off" spellCheck={false} onChange={(e) => setAssignee(e.target.value)} />
          <button type="submit" className="button">
            Apply
          </button>
        </div>
      </div>
    </form>
  );
}

function CreateIssueDialog({
  open,
  owner,
  repo,
  info,
  labels,
  milestones,
  onClose,
  onCreated,
}: RepoProps & {
  open: boolean;
  labels: Label[];
  milestones: MilestoneInfo[];
  onClose: () => void;
  onCreated: (number: number) => void;
}) {
  const ids = { title: useId(), body: useId(), milestone: useId(), parent: useId() };
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [milestoneId, setMilestoneId] = useState("");
  const [assignees, setAssignees] = useState<Actor[]>([]);
  const [parent, setParent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decision = publicWriteDecision(info.visibility);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setBody("");
    setLabelIds([]);
    setMilestoneId("");
    setAssignees([]);
    setParent("");
    setError(null);
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !decision.canConfirm) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setError("Give the issue a title.");
      return;
    }
    const parentIssueNumber = parent.trim() ? parseIssueNumber(parent) : undefined;
    if (parentIssueNumber === null) {
      setError("The parent issue must be an issue number, such as 12.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const issue = await api.createIssue(owner, repo, {
        title: trimmed,
        ...(body.trim() ? { body } : {}),
        ...(labelIds.length ? { labelIds } : {}),
        ...(milestoneId ? { milestoneId } : {}),
        ...(assignees.length ? { assigneeIds: assignees.map((a) => a.id) } : {}),
        ...(parentIssueNumber !== undefined ? { parentIssueNumber } : {}),
        ...(decision.visibilityConfirm ? { visibilityConfirm: decision.visibilityConfirm } : {}),
      });
      onCreated(issue.number);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} title={`New issue in ${info.nameWithOwner}`} onClose={onClose}>
      <form className="stack-form" onSubmit={submit}>
        <div className="field">
          <label htmlFor={ids.title} className="field-label">
            Title (required)
          </label>
          <input id={ids.title} value={title} maxLength={256} required onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={ids.body} className="field-label">
            Description
          </label>
          <textarea id={ids.body} value={body} rows={6} maxLength={65536} onChange={(e) => setBody(e.target.value)} />
        </div>
        {labels.length > 0 && (
          <fieldset className="label-options">
            <legend className="field-label">Labels</legend>
            {labels.map((l) => (
              <label key={l.id} className="check">
                <input type="checkbox" checked={labelIds.includes(l.id)} onChange={() => setLabelIds((ids) => toggleId(ids, l.id))} />
                <LabelChip name={l.name} color={l.color} />
              </label>
            ))}
          </fieldset>
        )}
        <div className="field">
          <label htmlFor={ids.milestone} className="field-label">
            Milestone
          </label>
          <select id={ids.milestone} value={milestoneId} onChange={(e) => setMilestoneId(e.target.value)}>
            <option value="">No milestone</option>
            {milestones.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
              </option>
            ))}
          </select>
        </div>
        <AssigneePicker
          label="Assignees"
          value={assignees}
          onChange={setAssignees}
          search={async (q) => (await api.repoAssignees(owner, repo, q)).members}
          disabled={busy}
        />
        <div className="field">
          <label htmlFor={ids.parent} className="field-label">
            Parent issue number (optional, makes this a sub-issue)
          </label>
          <input id={ids.parent} value={parent} inputMode="numeric" maxLength={11} onChange={(e) => setParent(e.target.value)} />
        </div>
        <VisibilityWarning visibility={info.visibility} repository={info.nameWithOwner} action="This issue" />
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <LiveRegion message={busy ? "Creating issue…" : null} />
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={busy || !decision.canConfirm}>
            {busy ? "Creating…" : info.visibility === "PUBLIC" ? "Create public issue" : "Create issue"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
