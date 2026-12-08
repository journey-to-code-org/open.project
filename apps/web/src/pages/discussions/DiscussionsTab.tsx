import { shortDate } from "../../dates";
import type { Category, DiscussionSummary } from "@open-project/core";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import * as api from "../../api";
import type { DiscussionStateFilter } from "../../api/discussions";
import { LiveRegion } from "../../components/LiveRegion";
import { useLiveInvalidation } from "../../live";
import { formatRoute } from "../../router";
import { useRepoInfo } from "./hooks";
import { NewDiscussionDialog } from "./NewDiscussionDialog";
import { answeredFilter, errorText, isDiscussionsDisabled, refreshesDiscussions, type AnsweredChoice } from "./view-model";
import "./discussions.css";

/** Repository discussions tab: filters, the list with paging, and a new discussion (section 3.7). Mounted by RepoPage. */
export function DiscussionsTab({ owner, repo }: { owner: string; repo: string }) {
  const ids = { category: useId(), answered: useId(), state: useId() };
  const { repo: info } = useRepoInfo(owner, repo);
  const [categories, setCategories] = useState<Category[] | null>(null);
  const [disabled, setDisabled] = useState(false);
  const [categoryId, setCategoryId] = useState("");
  const [answered, setAnswered] = useState<AnsweredChoice>("any");
  const [state, setState] = useState<DiscussionStateFilter>("open");
  const [items, setItems] = useState<DiscussionSummary[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const generation = useRef(0);

  // Categories first: a 409 here means Discussions are off, and the tab offers no writes.
  useEffect(() => {
    let alive = true;
    setCategories(null);
    setDisabled(false);
    api.categories(owner, repo).then(
      (result) => {
        if (alive) setCategories(result.categories);
      },
      (err: unknown) => {
        if (!alive) return;
        if (isDiscussionsDisabled(err)) setDisabled(true);
        else setError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [owner, repo]);

  const load = useCallback(
    async (cursor: string | null) => {
      const mine = ++generation.current;
      setLoading(true);
      setError(null);
      try {
        const page = await api.listDiscussions(owner, repo, {
          categoryId: categoryId || undefined,
          answered: answeredFilter(answered),
          state,
          cursor: cursor ?? undefined,
        });
        if (mine !== generation.current) return;
        setItems((current) => (cursor && current ? [...current, ...page.items] : page.items));
        setNextCursor(page.nextCursor);
        setStatus(`${cursor ? "Loaded more" : "Showing"} discussions.`);
      } catch (err) {
        if (mine !== generation.current) return;
        if (isDiscussionsDisabled(err)) setDisabled(true);
        else setError(errorText(err));
      } finally {
        if (mine === generation.current) setLoading(false);
      }
    },
    [owner, repo, categoryId, answered, state],
  );

  useEffect(() => {
    if (disabled) return;
    void load(null);
  }, [load, disabled]);

  useLiveInvalidation({ kind: "repo", owner, repo }, (message) => {
    if (!disabled && refreshesDiscussions(message.kind)) void load(null);
  });

  if (disabled) {
    return (
      <section className="discussions-tab" aria-labelledby="discussions-heading">
        <h2 id="discussions-heading">Discussions</h2>
        <p className="banner warn">
          Discussions are not enabled on <b>{owner}/{repo}</b>. A repository admin can turn them on in the repository's settings on GitHub. Nothing
          here can be changed until then.
        </p>
      </section>
    );
  }

  const answerable = categories?.some((c) => c.isAnswerable) ?? false;

  return (
    <section className="discussions-tab" aria-labelledby="discussions-heading">
      <div className="discussions-head">
        <h2 id="discussions-heading">Discussions</h2>
        <button type="button" className="button primary" onClick={() => setCreating(true)} disabled={!categories || categories.length === 0}>
          New discussion
        </button>
      </div>

      <form className="discussion-filters" onSubmit={(e) => e.preventDefault()} aria-label="Filter discussions">
        <label className="field" htmlFor={ids.category}>
          <span className="field-label">Category</span>
          <select id={ids.category} value={categoryId} onChange={(e) => setCategoryId(e.target.value)} disabled={!categories}>
            <option value="">All categories</option>
            {categories?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field" htmlFor={ids.answered}>
          <span className="field-label">Answers</span>
          <select id={ids.answered} value={answered} onChange={(e) => setAnswered(e.target.value as AnsweredChoice)} disabled={!answerable}>
            <option value="any">Any</option>
            <option value="answered">Answered</option>
            <option value="unanswered">Unanswered</option>
          </select>
        </label>
        <label className="field" htmlFor={ids.state}>
          <span className="field-label">State</span>
          <select id={ids.state} value={state} onChange={(e) => setState(e.target.value as DiscussionStateFilter)}>
            <option value="open">Open</option>
            <option value="closed">Closed</option>
            <option value="all">All</option>
          </select>
        </label>
      </form>

      {error && (
        <p className="error">
          {error}{" "}
          <button type="button" className="link" onClick={() => void load(null)}>
            Try again
          </button>
        </p>
      )}
      <LiveRegion message={error} tone="alert" />
      <LiveRegion message={loading ? "Loading discussions…" : status} />

      {items === null && !error && <p className="muted">Loading discussions…</p>}
      {items !== null && items.length === 0 && <p className="muted">No discussions match these filters.</p>}
      {items !== null && items.length > 0 && (
        <ul className="discussion-list">
          {items.map((d) => (
            <li key={d.id} className="card discussion-row">
              <a href={formatRoute({ name: "discussion", owner, repo, number: d.number })}>
                <b>{d.title}</b> <span className="muted">#{d.number}</span>
              </a>
              <div className="discussion-meta small">
                <span className="pill">{d.category.name}</span>
                {d.state === "CLOSED" ? <span className="pill closed">Closed</span> : <span className="pill open">Open</span>}
                {d.answered && <span className="pill answered">Answered</span>}
                {d.hasPoll && <span className="pill">Poll</span>}
                <span className="muted">
                  {d.commentCount === 1 ? "1 comment" : `${d.commentCount} comments`} · {d.author ?? "ghost"} · updated{" "}
                  <time dateTime={d.updatedAt}>{shortDate(d.updatedAt)}</time>
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {nextCursor && (
        <button type="button" className="button" onClick={() => void load(nextCursor)} disabled={loading}>
          {loading ? "Loading…" : "Load more"}
        </button>
      )}

      {categories && (
        <NewDiscussionDialog
          open={creating}
          owner={owner}
          repo={repo}
          categories={categories}
          visibility={info?.visibility ?? null}
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            location.hash = formatRoute({ name: "discussion", owner, repo, number: created.number });
          }}
        />
      )}
    </section>
  );
}
