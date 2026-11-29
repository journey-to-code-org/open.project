import type { PullSummary, RepoGateConfig, RepoInfo } from "@open-project/core";
import { useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../../api/pulls";
import { Dialog } from "../../components/Dialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning, canConfirmVisibility, visibilityConfirmFor } from "../../components/VisibilityWarning";
import { formatRoute } from "../../router";
import {
  BRANCH_TYPES,
  branchFor,
  changelogLineError,
  changelogTitleError,
  errorText,
  retitle,
  safeHref,
  slugError,
  suggestSlug,
  type BranchType,
} from "./view-model";

export interface ChangelogPrDialogProps {
  open: boolean;
  owner: string;
  repo: string;
  config: RepoGateConfig;
  visibility: RepoInfo["visibility"] | null;
  onClose: () => void;
  onCreated: (pull: PullSummary) => void;
}

/**
 * A changelog pull request: a new feat, fix, chore or docs branch from staging with one line under
 * ## [Unreleased], opened into staging as the signed-in person. The server builds the bullet and checks
 * every field again.
 */
export function ChangelogPrDialog({ open, owner, repo, config, visibility, onClose, onCreated }: ChangelogPrDialogProps) {
  const ids = { type: useId(), slug: useId(), title: useId(), line: useId(), body: useId(), slugHint: useId(), lineHint: useId() };
  const [type, setType] = useState<BranchType>("feat");
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("feat: ");
  const [line, setLine] = useState("");
  const [body, setBody] = useState("");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<PullSummary | null>(null);

  useEffect(() => {
    if (!open) return;
    setType("feat");
    setSlug("");
    setTitle("feat: ");
    setLine("");
    setBody("");
    setTried(false);
    setError(null);
    setCreated(null);
  }, [open]);

  const problems = { slug: slugError(slug), title: changelogTitleError(title), line: changelogLineError(line) };
  const valid = !problems.slug && !problems.title && !problems.line;
  const changelogFile = config.changelogFile ?? "CHANGELOG.md";

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (busy || !valid || !canConfirmVisibility(visibility)) return;
    setBusy(true);
    setError(null);
    try {
      const pull = await api.createChangelogPr(owner, repo, {
        branch: branchFor(type, slug),
        title,
        line: line.trim(),
        ...(body.trim() ? { body } : {}),
        visibilityConfirm: visibilityConfirmFor(visibility),
      });
      setCreated(pull);
      onCreated(pull);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const fieldError = (problem: string | null) => (tried && problem ? <span className="error field-error">{problem}</span> : null);
  const githubUrl = created ? safeHref(created.url) : null;

  return (
    <Dialog
      open={open}
      title="New changelog pull request"
      description={`A branch is made from ${config.stagingBranch}, one line is added under ## [Unreleased] in ${changelogFile}, and a pull request into ${config.stagingBranch} is opened as you.`}
      onClose={onClose}
    >
      {created ? (
        <div className="stack">
          <p role="status">
            Opened pull request #{created.number}: {created.title}
          </p>
          <p>
            <a href={formatRoute({ name: "pull", owner, repo, number: created.number })} onClick={onClose}>
              Open #{created.number} here
            </a>
            {githubUrl && (
              <>
                {" or "}
                <a href={githubUrl} target="_blank" rel="noopener noreferrer">
                  on GitHub
                </a>
              </>
            )}
          </p>
          <div className="dialog-actions">
            <button type="button" className="button primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <form className="stack" onSubmit={submit} noValidate>
          <div className="inline-fields">
            <label htmlFor={ids.type} className="field">
              Type
              <select
                id={ids.type}
                value={type}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value as BranchType;
                  setTitle((current) => retitle(current, type, next));
                  setType(next);
                }}
              >
                {BRANCH_TYPES.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor={ids.slug} className="field grow">
              Branch name
              <input
                id={ids.slug}
                value={slug}
                maxLength={60}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={ids.slugHint}
                aria-invalid={tried && problems.slug !== null}
                disabled={busy}
                onChange={(e) => setSlug(e.target.value)}
              />
              <span id={ids.slugHint} className="muted small">
                Branch: <code>{branchFor(type, slug || "…")}</code>
                {line.trim() && !slug && (
                  <>
                    {" "}
                    <button type="button" className="link" onClick={() => setSlug(suggestSlug(line))}>
                      Use the changelog line
                    </button>
                  </>
                )}
              </span>
              {fieldError(problems.slug)}
            </label>
          </div>
          <label htmlFor={ids.line} className="field">
            Changelog line
            <input
              id={ids.line}
              value={line}
              maxLength={300}
              aria-describedby={ids.lineHint}
              aria-invalid={tried && problems.line !== null}
              disabled={busy}
              onChange={(e) => setLine(e.target.value)}
            />
            <span id={ids.lineHint} className="muted small">
              One sentence. The "- " bullet is added for you.
            </span>
            {fieldError(problems.line)}
          </label>
          <label htmlFor={ids.title} className="field">
            Title (the commit subject)
            <input
              id={ids.title}
              value={title}
              maxLength={256}
              aria-invalid={tried && problems.title !== null}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
            {fieldError(problems.title)}
          </label>
          <label htmlFor={ids.body} className="field">
            Description (optional)
            <textarea id={ids.body} rows={4} value={body} maxLength={65536} disabled={busy} onChange={(e) => setBody(e.target.value)} />
          </label>
          <VisibilityWarning visibility={visibility} repository={`${owner}/${repo}`} action="The branch, the changelog line and the pull request" />
          {error && <p className="error">{error}</p>}
          <LiveRegion message={tried && !valid ? "Fix the highlighted fields." : error} tone="alert" />
          <LiveRegion message={busy ? "Opening the pull request…" : null} />
          <div className="dialog-actions">
            <button type="button" className="button" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="button primary" disabled={busy || !canConfirmVisibility(visibility)}>
              {busy ? "Opening…" : "Open pull request"}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
