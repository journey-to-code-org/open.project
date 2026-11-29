import type { CheckSummary } from "@open-project/core";
import { useId } from "react";
import { CHECK_STATE_TEXT, checkCounts, safeHref, shortOid, sortChecks } from "./view-model";

/** Check runs and commit statuses at one commit, failing first, each with its details link. */
export function ChecksList({ summary, title, level = 2 }: { summary: CheckSummary; title: string; level?: 2 | 3 }) {
  const headingId = useId();
  const Heading = level === 2 ? "h2" : "h3";
  const counts = checkCounts(summary.checks);
  return (
    <section className="pulls-section" aria-labelledby={headingId}>
      <Heading id={headingId}>{title}</Heading>
      {summary.checks.length === 0 ? (
        <p className="muted">No checks reported at {shortOid(summary.headOid)}.</p>
      ) : (
        <>
          <p className="muted">
            {counts.FAILURE} failed, {counts.PENDING} pending and {counts.SUCCESS} passed at <code>{shortOid(summary.headOid)}</code>.
          </p>
          <ul className="check-list">
            {sortChecks(summary.checks).map((check, index) => {
              const href = safeHref(check.url);
              return (
                <li key={`${check.kind}:${check.name}:${index}`} className="check-row">
                  <span className={`state-badge ${check.state.toLowerCase()}`}>{CHECK_STATE_TEXT[check.state]}</span>
                  <span className="check-name">{check.name}</span>
                  <span className="muted small">{check.kind === "STATUS" ? "status" : "check run"}</span>
                  {href && (
                    <a href={href} target="_blank" rel="noopener noreferrer">
                      Details<span className="sr-only"> for {check.name}</span>
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
