import type { CheckSummary } from "@open-project/core";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import * as api from "../../api/pulls";
import type { ReleaseView } from "../../api/pulls";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { useLiveInvalidation } from "../../live";
import { formatRoute } from "../../router";
import { ChangelogPrDialog } from "./ChangelogPrDialog";
import { ChecksList } from "./ChecksList";
import { DeployStatus } from "./DeployStatus";
import { useCoalesced } from "./use-refresh";
import { errorText, releasePrBlocker, shortOid } from "./view-model";
import "./pulls.css";

/**
 * The release view for a REPO_GATES repository (DESIGN.md 3.6): staging against main, both versions, the
 * unreleased changelog entries, deploy status, the open release pull request, and the two pull request
 * actions. Opening the release pull request needs the staging version typed out; merging it happens on its
 * own page with every gate.
 */
export function ReleaseTab({ owner, repo }: { owner: string; repo: string }) {
  const headingId = useId();
  const [status, setStatus] = useState<ReleaseView | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stagingChecks, setStagingChecks] = useState<CheckSummary | null>(null);
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    setError(null);
    api.releaseStatus(owner, repo).then(
      (next) => {
        if (mine !== seq.current) return;
        setStatus(next);
        setMissing(false);
        api.checks(owner, repo, next.config.stagingBranch).then(
          (found) => {
            if (mine === seq.current) setStagingChecks(found);
          },
          () => {
            if (mine === seq.current) setStagingChecks(null);
          },
        );
      },
      (err: unknown) => {
        if (mine !== seq.current) return;
        if ((err as { status?: number }).status === 404) setMissing(true);
        else {
          setError(errorText(err));
          setAlert(errorText(err));
        }
      },
    );
  }, [owner, repo]);

  useEffect(() => {
    setStatus(null);
    setMissing(false);
    load();
  }, [load]);

  // Pushes, releases and check runs re-read the view, once per burst.
  const refresh = useCoalesced(load, 3000);
  useLiveInvalidation({ kind: "repo", owner, repo }, refresh);

  async function openRelease() {
    if (!status?.staging.version) return;
    setBusy(true);
    setReleaseError(null);
    setAlert(null);
    try {
      // ConfirmDialog only enables the button once the typed text equals this version.
      const pull = await api.openReleasePr(owner, repo, {
        confirm: status.staging.version,
        visibilityConfirm: visibilityConfirmFor(status.visibility),
      });
      setReleaseOpen(false);
      setAnnounce(`Opened release pull request #${pull.number}.`);
      load();
    } catch (err) {
      // ConfirmDialog shows and announces this error itself.
      setReleaseError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (missing) {
    return (
      <section className="release-tab pulls-scope" aria-labelledby={headingId}>
        <h2 id={headingId}>Release</h2>
        <p className="muted">
          This repository has no release configuration (REPO_GATES), so there is no release view and open.project offers no staging or
          release actions here.
        </p>
      </section>
    );
  }
  if (!status) {
    return (
      <section className="release-tab pulls-scope" aria-labelledby={headingId}>
        <h2 id={headingId}>Release</h2>
        {error ? (
          <p className="error">
            {error}{" "}
            <button type="button" className="link" onClick={load}>
              Try again
            </button>
          </p>
        ) : (
          <p className="muted" role="status">
            Loading the release view…
          </p>
        )}
        <LiveRegion message={alert} tone="alert" />
      </section>
    );
  }

  const { config } = status;
  const blocker = releasePrBlocker(status);
  const version = status.staging.version;

  return (
    <section className="release-tab pulls-scope" aria-labelledby={headingId}>
      <h2 id={headingId}>Release</h2>
      {error && <p className="error">{error}</p>}

      <dl className="facts release-facts">
        <dt>
          Staging (<code>{config.stagingBranch}</code>)
        </dt>
        <dd>
          Version {status.staging.version ?? "unknown"} at <code>{shortOid(status.staging.oid)}</code>
        </dd>
        <dt>
          Main (<code>{config.mainBranch}</code>)
        </dt>
        <dd>
          Version {status.main.version ?? "unknown"} at <code>{shortOid(status.main.oid)}</code>
        </dd>
        <dt>Staging against main</dt>
        <dd>
          {status.aheadBy} {status.aheadBy === 1 ? "commit" : "commits"} ahead and {status.behindBy} behind.{" "}
          <span className="muted">
            The behind count includes the merge commits of earlier releases, so staging can be behind main with nothing missing.
          </span>
        </dd>
        <dt>Release pull request</dt>
        <dd>
          {status.openReleasePr ? (
            <a href={formatRoute({ name: "pull", owner, repo, number: status.openReleasePr.number })}>
              #{status.openReleasePr.number} {status.openReleasePr.title}
            </a>
          ) : (
            "None open"
          )}
        </dd>
      </dl>

      <section className="pulls-section" aria-label="Unreleased changes">
        <h3>
          Unreleased in <code>{config.changelogFile ?? "the changelog"}</code> on {config.stagingBranch}
        </h3>
        {status.unreleased.length === 0 ? (
          <p className="muted">Nothing under ## [Unreleased].</p>
        ) : (
          <ul className="unreleased-list">
            {status.unreleased.map((entry, index) => (
              <li key={`${index}:${entry}`}>{entry}</li>
            ))}
          </ul>
        )}
      </section>

      <DeployStatus deployments={status.deployments} />
      {stagingChecks && <ChecksList summary={stagingChecks} title={`Checks on ${config.stagingBranch}`} level={3} />}

      <section className="pulls-section" aria-label="Release actions">
        <h3>Actions</h3>
        <div className="button-row">
          <button type="button" className="button primary" disabled={blocker !== null} onClick={() => setReleaseOpen(true)}>
            Open the release pull request
          </button>
          {config.changelogFile && (
            <button type="button" className="button" onClick={() => setChangelogOpen(true)}>
              New changelog pull request
            </button>
          )}
        </div>
        {blocker && <p className="muted">{blocker}</p>}
        <p className="muted small">
          Release preparation (the version bump and the changelog move) stays a local step. Merging the release pull request needs every gate,
          the typed version and a main merger, on the pull request's page.
        </p>
      </section>

      <ConfirmDialog
        open={releaseOpen}
        title={`Open the release pull request for ${version ?? "staging"}`}
        description={
          <>
            <p>
              This opens <code>{config.stagingBranch}</code> into <code>{config.mainBranch}</code> as you, titled "Release {version}", with the
              unreleased entries as its description. It does not merge anything.
            </p>
            <VisibilityWarning visibility={status.visibility} repository={`${owner}/${repo}`} action="The release pull request" />
          </>
        }
        confirmLabel="Open release pull request"
        requireText={version ?? undefined}
        busy={busy}
        error={releaseError}
        onConfirm={openRelease}
        onCancel={() => {
          setReleaseOpen(false);
          setReleaseError(null);
        }}
      />
      {config.changelogFile && (
        <ChangelogPrDialog
          open={changelogOpen}
          owner={owner}
          repo={repo}
          config={config}
          visibility={status.visibility}
          onClose={() => setChangelogOpen(false)}
          onCreated={(pull) => setAnnounce(`Opened changelog pull request #${pull.number}.`)}
        />
      )}
      <LiveRegion message={announce} />
      <LiveRegion message={alert} tone="alert" />
    </section>
  );
}
