import { shortDate } from "../../dates";
import type { PullSummary, RepoGateConfig } from "@open-project/core";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { me } from "../../api/me";
import * as api from "../../api/pulls";
import type { PullStateFilter } from "../../api/pulls";
import { LabelChip } from "../../components/LabelChip";
import { LiveRegion } from "../../components/LiveRegion";
import { useLiveInvalidation } from "../../live";
import { formatRoute, keepIfSame, watchHashQuery } from "../../router";
import { useCoalesced } from "./use-refresh";
import {
  NO_CONFIG_QUEUE_NOTE,
  checksText,
  errorText,
  filterByAuthor,
  formatQueueFilter,
  isBranchName,
  mergeStateText,
  parseQueueFilter,
  queueGates,
  reviewDecisionText,
  whenText,
  type QueueFilter,
} from "./view-model";
import "./pulls.css";

const STATE_OPTIONS: { value: PullStateFilter; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
  { value: "merged", label: "Merged" },
  { value: "all", label: "All" },
];
const PAGE = 25;

/**
 * The pull request queue (DESIGN.md 3.6): state, base and author filters, and per pull request its draft
 * state, review decision, checks rollup, merge state and the gates a summary decides. The filter lives in
 * the address, so a reload keeps it.
 */
export function PullsTab({ owner, repo }: { owner: string; repo: string }) {
  const ids = { heading: useId(), state: useId(), base: useId(), author: useId(), bases: useId() };
  const [filter, setFilter] = useState<QueueFilter>(() => parseQueueFilter(location.hash));
  const [form, setForm] = useState<QueueFilter>(filter);
  const [formError, setFormError] = useState<string | null>(null);
  const [items, setItems] = useState<PullSummary[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [config, setConfig] = useState<RepoGateConfig | null>(null);
  const [viewer, setViewer] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const seq = useRef(0);

  // A link that changes only the query does not remount this tab, so the filter is read from the address again.
  useEffect(
    () =>
      watchHashQuery(parseQueueFilter, (next) => {
        setFilter((previous) => keepIfSame(previous, next, formatQueueFilter));
        setForm((previous) => keepIfSame(previous, next, formatQueueFilter));
      }),
    [],
  );

  useEffect(() => {
    me().then(
      (who) => setViewer(who.login),
      () => setViewer(null),
    );
  }, []);

  const load = useCallback(
    (cursor: string | null) => {
      const mine = ++seq.current;
      setLoading(true);
      setError(null);
      api.listPulls(owner, repo, { state: filter.state, base: filter.base || undefined, cursor }).then(
        (page) => {
          if (mine !== seq.current) return;
          setItems((previous) => (cursor && previous ? [...previous, ...page.items] : page.items));
          setNextCursor(page.nextCursor);
          setConfig(page.config);
          setLoading(false);
          setStatus(cursor ? `${page.items.length} more pull requests loaded.` : `${page.items.length} pull requests loaded.`);
        },
        (err: unknown) => {
          if (mine !== seq.current) return;
          setError(errorText(err));
          setLoading(false);
        },
      );
    },
    [owner, repo, filter.state, filter.base],
  );

  useEffect(() => {
    setItems(null);
    load(null);
  }, [load]);

  // Live updates re-read the first page. When more pages are open, a button offers it instead, so the
  // list does not jump while someone reads it.
  const [stale, setStale] = useState(false);
  const shown = useRef(0);
  shown.current = items?.length ?? 0;
  const refresh = useCoalesced(() => load(null), 3000);
  useLiveInvalidation({ kind: "repo", owner, repo }, () => {
    if (shown.current <= PAGE) refresh();
    else setStale(true);
  });

  function apply(next: QueueFilter, event?: FormEvent) {
    event?.preventDefault();
    const base = next.base.trim();
    if (base && !isBranchName(base)) {
      setFormError("Enter a branch name such as staging or feat/export.");
      return;
    }
    const clean = { ...next, base, author: next.author.trim() };
    setFormError(null);
    setForm(clean);
    setFilter(clean);
    setStale(false);
    const [route] = location.hash.split("?");
    history.replaceState(null, "", `${route ?? ""}${formatQueueFilter(clean)}`);
  }

  const visible = items ? filterByAuthor(items, filter.author) : [];

  return (
    <section className="pulls-tab pulls-scope" aria-labelledby={ids.heading}>
      <h2 id={ids.heading}>Pull requests</h2>

      <form className="pulls-filters" onSubmit={(event) => apply(form, event)}>
        <label htmlFor={ids.state} className="field">
          State
          <select id={ids.state} value={form.state} onChange={(event) => setForm({ ...form, state: event.target.value as PullStateFilter })}>
            {STATE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor={ids.base} className="field">
          Base branch
          <input
            id={ids.base}
            list={ids.bases}
            value={form.base}
            placeholder="any"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setForm({ ...form, base: event.target.value })}
          />
        </label>
        <datalist id={ids.bases}>
          {config && <option value={config.stagingBranch} />}
          {config && <option value={config.mainBranch} />}
        </datalist>
        <label htmlFor={ids.author} className="field">
          Author
          <input
            id={ids.author}
            value={form.author}
            placeholder="any"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setForm({ ...form, author: event.target.value })}
          />
        </label>
        <div className="filter-actions">
          <button type="submit" className="button primary">
            Apply
          </button>
          {config && (
            <>
              <button type="button" className="button" onClick={() => apply({ ...filter, state: "open", base: config.stagingBranch })}>
                Open into {config.stagingBranch}
              </button>
              <button type="button" className="button" onClick={() => apply({ ...filter, state: "open", base: config.mainBranch })}>
                Open into {config.mainBranch}
              </button>
            </>
          )}
        </div>
        {formError && <p className="error">{formError}</p>}
      </form>
      <p className="muted small">The author filter applies to the pull requests loaded so far.</p>

      {items !== null && !config && <p className="muted">{NO_CONFIG_QUEUE_NOTE}</p>}
      {config && (
        <p className="muted">
          Release gates apply here: feature pull requests merge into <code>{config.stagingBranch}</code>, and only{" "}
          <code>{config.stagingBranch}</code> merges into <code>{config.mainBranch}</code>.{" "}
          <a href={formatRoute({ name: "repo", owner, repo, tab: "release" })}>Release and changelog pull requests</a>
        </p>
      )}

      {error && <p className="error">{error}</p>}
      {stale && (
        <p className="banner ok">
          There is new activity.{" "}
          <button
            type="button"
            className="link"
            onClick={() => {
              setStale(false);
              load(null);
            }}
          >
            Reload the list
          </button>
        </p>
      )}
      {items === null && !error && (
        <p className="muted" role="status">
          Loading pull requests…
        </p>
      )}

      {items !== null && visible.length === 0 && !loading && <p className="muted">No pull requests match.</p>}
      {visible.length > 0 && (
        <div className="table-wrap">
          <table className="data-table pulls-table">
            <caption className="sr-only">
              Pull requests in {owner}/{repo}
            </caption>
            <thead>
              <tr>
                <th scope="col">Pull request</th>
                <th scope="col">Base and head</th>
                <th scope="col">Review</th>
                <th scope="col">Checks</th>
                <th scope="col">Merge state</th>
                {config && <th scope="col">Gates</th>}
                <th scope="col">Updated</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((pull) => {
                const gates = queueGates(pull, config, viewer);
                return (
                  <tr key={pull.id}>
                    <td data-label="Pull request">
                      <a href={formatRoute({ name: "pull", owner, repo, number: pull.number })}>{pull.title}</a>{" "}
                      <span className="muted">#{pull.number}</span>
                      {pull.isDraft && <span className="pill">draft</span>}
                      {pull.state !== "OPEN" && <span className={`pill ${pull.state.toLowerCase()}`}>{pull.state.toLowerCase()}</span>}
                      <div className="muted small">{pull.author ? `@${pull.author}` : "unknown author"}</div>
                      {pull.labels.length > 0 && (
                        <div className="chip-row">
                          {pull.labels.map((label) => (
                            <LabelChip key={label.id} name={label.name} color={label.color} />
                          ))}
                        </div>
                      )}
                    </td>
                    <td data-label="Base and head">
                      <code>{pull.baseRef}</code> <span aria-hidden="true">←</span>
                      <span className="sr-only"> from </span> <code>{pull.headRef}</code>
                      {pull.isCrossRepository && <span className="pill">fork</span>}
                    </td>
                    <td data-label="Review">{reviewDecisionText(pull.reviewDecision)}</td>
                    <td data-label="Checks">
                      <span className={`state-badge ${(pull.checksState ?? "none").toLowerCase()}`}>{checksText(pull.checksState)}</span>
                    </td>
                    <td data-label="Merge state">{mergeStateText(pull)}</td>
                    {config && (
                      <td data-label="Gates">
                        {pull.state !== "OPEN" ? (
                          <span className="muted">Not open</span>
                        ) : gates.blocking ? (
                          <span className="gate-inline fail">Blocked: {gates.blocking.message}</span>
                        ) : (
                          <span className="gate-inline pass">Pre-checks pass</span>
                        )}
                      </td>
                    )}
                    <td data-label="Updated" className="updated" title={whenText(pull.updatedAt)}>
                      {shortDate(pull.updatedAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {config && visible.length > 0 && (
        <p className="muted small">
          The queue judges the gates a list can decide: base, release head, draft, conflicts, merge state and main mergers. Required
          checks, the changelog and the version are judged on each pull request's page.
        </p>
      )}
      {nextCursor && (
        <button type="button" className="button" disabled={loading} onClick={() => load(nextCursor)}>
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
      <LiveRegion message={status} />
      <LiveRegion message={error ?? formError} tone="alert" />
    </section>
  );
}
