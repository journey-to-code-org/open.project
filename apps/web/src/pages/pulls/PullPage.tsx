import type { Actor } from "@open-project/core";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import * as api from "../../api/pulls";
import type { PullGateFacts, PullView } from "../../api/pulls";
import { AssigneePicker } from "../../components/AssigneePicker";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LabelChip } from "../../components/LabelChip";
import { LiveRegion } from "../../components/LiveRegion";
import { useLiveInvalidation } from "../../live";
import { Markdown } from "../../markdown/Markdown";
import { formatRoute, type Route } from "../../router";
import { useLabelsAndMilestones } from "../repo/IssuesTab";
import { LabelsEditor, MilestoneEditor, type MetaEditorProps } from "../repo/MetaEditors";
import { ChecksList } from "./ChecksList";
import { GateList } from "./GateList";
import { MergeDialog } from "./MergeDialog";
import { ReviewWorkspace } from "./ReviewWorkspace";
import { useCoalesced } from "./use-refresh";
import {
  errorText,
  mergeStateText,
  pageGates,
  pullStateText,
  reviewDecisionText,
  reviewerCandidates,
  reviewStateText,
  safeHref,
  updateBranchBlocker,
} from "./view-model";
import "./pulls.css";

type PullRoute = Extract<Route, { name: "pull" }>;

/**
 * A pull request (DESIGN.md 3.6): description, checks, the merge gates and the merge dialog, reviewers,
 * draft, update branch, close and reopen, and the review workspace. Everything is read and written as the
 * signed-in person; the page re-reads after each write and on live invalidations.
 */
export function PullPage({ route }: { route: PullRoute }) {
  const { owner, repo, number } = route;
  const ids = { description: useId(), gates: useId(), reviews: useId(), actions: useId() };
  const [pull, setPull] = useState<PullView | null>(null);
  // undefined while loading; null when the repository has no REPO_GATES entry.
  const [facts, setFacts] = useState<PullGateFacts | null | undefined>(undefined);
  const [factsError, setFactsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const seq = useRef(0);

  const reload = useCallback(() => {
    const mine = ++seq.current;
    api.getPull(owner, repo, number).then(
      (next) => {
        if (mine !== seq.current) return;
        setPull(next);
        setError(null);
      },
      (err: unknown) => {
        if (mine !== seq.current) return;
        setError(errorText(err));
        setAlert(errorText(err));
      },
    );
    api.pullGates(owner, repo, number).then(
      (next) => {
        if (mine !== seq.current) return;
        setFacts(next.facts);
        setFactsError(null);
      },
      (err: unknown) => {
        if (mine !== seq.current) return;
        setFactsError(errorText(err));
      },
    );
  }, [owner, repo, number]);

  useEffect(() => {
    setPull(null);
    setFacts(undefined);
    setError(null);
    reload();
  }, [reload]);

  const refresh = useCoalesced(reload, 3000);
  useLiveInvalidation({ kind: "repo", owner, repo }, refresh);
  const meta = useLabelsAndMilestones(owner, repo, "OPEN");

  /** One action at a time: announce the result, re-read, and show and announce a failure. */
  async function run(name: string, action: () => Promise<void>, done: string) {
    setBusy(name);
    setActionError(null);
    setAlert(null);
    try {
      await action();
      setAnnounce(done);
      reload();
    } catch (err) {
      const message = errorText(err);
      setActionError(message);
      setAlert(message);
    } finally {
      setBusy(null);
    }
  }

  const backLink = (
    <p className="muted small">
      <a href={formatRoute({ name: "repo", owner, repo, tab: "pulls" })}>
        {owner}/{repo} pull requests
      </a>
    </p>
  );

  // Same article, header and h1 as the loaded page, so the focus the shell puts on the h1 survives loading.
  if (!pull) {
    return (
      <article className="pull-page pulls-scope">
        <header className="pull-head">
          {backLink}
          <h1 className="page-title">Pull request #{number}</h1>
          {error ? <p className="error">{error}</p> : <p className="muted">Loading the pull request…</p>}
        </header>
        <LiveRegion message={alert} tone="alert" />
      </article>
    );
  }

  const open = pull.state === "OPEN";
  // Labels and milestone (D46): the same editors as the issue page, sent to this pull request's PATCH.
  const metaProps: MetaEditorProps = {
    visibility: pull.visibility,
    repository: `${owner}/${repo}`,
    current: { labels: pull.labels, milestone: pull.milestone },
    labels: meta.labels,
    milestones: meta.milestones,
    metaError: meta.error,
    save: (patch) => api.updatePullMeta(owner, repo, pull.number, patch),
    refresh: (message) => {
      setAnnounce(message);
      reload();
    },
  };
  const githubUrl = safeHref(pull.url);
  const updateBlocker = updateBranchBlocker(pull, facts ? facts.config : null);
  const gates = facts === undefined ? null : pageGates(facts);

  async function closePull() {
    if (!pull) return;
    setBusy("close");
    setActionError(null);
    try {
      await api.setPullState(owner, repo, pull.number, "CLOSED");
      setCloseOpen(false);
      setAnnounce("Pull request closed.");
      reload();
    } catch (err) {
      // ConfirmDialog shows and announces this error itself.
      setActionError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <article className="pull-page pulls-scope">
      <header className="pull-head">
        {backLink}
        <h1 className="page-title">
          {pull.title} <span className="muted">#{pull.number}</span>
        </h1>
        <p className="pull-meta">
          <span className={`pill ${pull.state.toLowerCase()}`}>{pullStateText(pull)}</span> <code>{pull.headRef}</code>
          {pull.isCrossRepository && pull.headRepository ? ` (from ${pull.headRepository})` : ""} into <code>{pull.baseRef}</code>, opened by{" "}
          {pull.author ? `@${pull.author}` : "someone"}. {pull.commits} {pull.commits === 1 ? "commit" : "commits"}.{" "}
          {githubUrl && (
            <a href={githubUrl} target="_blank" rel="noopener noreferrer">
              View on GitHub
            </a>
          )}
        </p>
        {pull.labels.length > 0 && (
          <div className="chip-row">
            {pull.labels.map((label) => (
              <LabelChip key={label.id} name={label.name} color={label.color} />
            ))}
          </div>
        )}
        {error && <p className="error">The latest refresh failed: {error}</p>}
      </header>

      <div className="pull-layout">
        <div className="pull-main">
          <section className="pulls-section" aria-labelledby={ids.description}>
            <h2 id={ids.description}>Description</h2>
            <Markdown text={pull.body} />
          </section>
          <ChecksList summary={pull.checks} title="Checks on the head commit" />
          <ReviewWorkspace
            owner={owner}
            repo={repo}
            pull={pull}
            onChanged={reload}
            announce={setAnnounce}
            alert={setAlert}
          />
        </div>

        <aside className="pull-side" aria-label="Pull request status and actions">
          <section className="pulls-section" aria-labelledby={ids.gates}>
            <h2 id={ids.gates}>Merge</h2>
            <p>
              {mergeStateText(pull)}. {reviewDecisionText(pull.reviewDecision)}.
            </p>
            {open && (
              <>
                {gates === null && !factsError && <p className="muted">Checking the release gates…</p>}
                {factsError && <p className="error">The release gates could not load: {factsError}</p>}
                {facts === null ? (
                  <>
                    <p className="muted">open.project merges only where release gates are set up, and this repository has none.</p>
                    <a className="button" href={pull.url} target="_blank" rel="noreferrer">
                      Merge on GitHub
                    </a>
                  </>
                ) : (
                  <>
                    {gates && <GateList gates={gates} label="Release gates" />}
                    <button type="button" className="button primary" onClick={() => setMergeOpen(true)} disabled={facts === undefined}>
                      Merge…
                    </button>
                  </>
                )}
              </>
            )}
          </section>

          <ReviewersPanel owner={owner} repo={repo} pull={pull} headingId={ids.reviews} busy={busy} run={run} />

          <section className="pulls-section" aria-label="Labels and milestone">
            <LabelsEditor {...metaProps} />
            <MilestoneEditor {...metaProps} />
          </section>

          <section className="pulls-section" aria-labelledby={ids.actions}>
            <h2 id={ids.actions}>Actions</h2>
            {open ? (
              <div className="stack">
                <button
                  type="button"
                  className="button"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(
                      "draft",
                      () => api.setDraft(owner, repo, pull.number, !pull.isDraft),
                      pull.isDraft ? "Marked ready for review." : "Converted to a draft.",
                    )
                  }
                >
                  {busy === "draft" ? "Saving…" : pull.isDraft ? "Mark ready for review" : "Convert to draft"}
                </button>
                <button
                  type="button"
                  className="button"
                  disabled={busy !== null || facts === undefined || updateBlocker !== null}
                  aria-describedby={updateBlocker ? `${ids.actions}-update` : undefined}
                  onClick={() =>
                    void run("update", () => api.updateBranch(owner, repo, pull.number, pull.headOid!), `Merged ${pull.baseRef} into ${pull.headRef}.`)
                  }
                >
                  {busy === "update" ? "Updating…" : "Update branch"}
                </button>
                {updateBlocker && (
                  <p id={`${ids.actions}-update`} className="muted small">
                    {updateBlocker}
                  </p>
                )}
                <button type="button" className="button" disabled={busy !== null} onClick={() => setCloseOpen(true)}>
                  Close pull request
                </button>
              </div>
            ) : pull.state === "CLOSED" ? (
              <button
                type="button"
                className="button"
                disabled={busy !== null}
                onClick={() => void run("reopen", () => api.setPullState(owner, repo, pull.number, "OPEN"), "Pull request reopened.")}
              >
                {busy === "reopen" ? "Reopening…" : "Reopen pull request"}
              </button>
            ) : (
              <p className="muted">This pull request is merged.</p>
            )}
            {actionError && <p className="error">{actionError}</p>}
          </section>
        </aside>
      </div>

      <MergeDialog
        open={mergeOpen}
        owner={owner}
        repo={repo}
        pull={pull}
        facts={facts ?? null}
        onClose={() => setMergeOpen(false)}
        onMerged={() => {
          setMergeOpen(false);
          setAnnounce(`Merged #${pull.number} into ${pull.baseRef}.`);
          reload();
        }}
      />
      <ConfirmDialog
        open={closeOpen}
        title={`Close #${pull.number}?`}
        description="The pull request closes without merging. You can reopen it later."
        confirmLabel="Close pull request"
        busy={busy === "close"}
        error={closeOpen ? actionError : null}
        onConfirm={closePull}
        onCancel={() => {
          setCloseOpen(false);
          setActionError(null);
        }}
      />
      <LiveRegion message={announce} />
      <LiveRegion message={alert} tone="alert" />
    </article>
  );
}

/** Review state, requested reviewers, and requesting more (union: existing requests stay). */
function ReviewersPanel({
  owner,
  repo,
  pull,
  headingId,
  busy,
  run,
}: {
  owner: string;
  repo: string;
  pull: PullView;
  headingId: string;
  busy: string | null;
  run: (name: string, action: () => Promise<void>, done: string) => Promise<void>;
}) {
  const [picked, setPicked] = useState<Actor[]>([]);
  const search = (query: string) => api.reviewerSuggestions(owner, repo, query).then((found) => reviewerCandidates(found.users, pull));

  return (
    <section className="pulls-section" aria-labelledby={headingId}>
      <h2 id={headingId}>Reviews</h2>
      {pull.latestReviews.length === 0 ? (
        <p className="muted">No reviews yet.</p>
      ) : (
        <ul className="plain-list">
          {pull.latestReviews.map((review, index) => (
            <li key={`${review.author ?? "someone"}:${index}`}>
              {review.author ? `@${review.author}` : "Someone"} {reviewStateText(review.state)}
            </li>
          ))}
        </ul>
      )}
      {pull.reviewRequests.length > 0 && (
        <p>
          Waiting on {pull.reviewRequests.map((actor) => `@${actor.login}`).join(", ")}.
        </p>
      )}
      {pull.state === "OPEN" && (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (picked.length === 0 || busy !== null) return;
            const names = picked.map((actor) => `@${actor.login}`).join(", ");
            void run(
              "reviewers",
              async () => {
                await api.requestReviewers(
                  owner,
                  repo,
                  pull.number,
                  picked.map((actor) => actor.id),
                );
                setPicked([]);
              },
              `Asked ${names} to review.`,
            );
          }}
        >
          <AssigneePicker label="Request reviewers" value={picked} onChange={setPicked} search={search} disabled={busy !== null} />
          <div>
            <button type="submit" className="button" disabled={picked.length === 0 || busy !== null}>
              {busy === "reviewers" ? "Requesting…" : "Request review"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
