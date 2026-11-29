import type { DeploymentInfo } from "@open-project/core";
import { useId } from "react";
import { deployStateText, latestPerEnvironment, safeHref, whenText } from "./view-model";

/** The newest deployment per environment, read from GitHub when the tab loads (DESIGN.md D5, D39). */
export function DeployStatus({ deployments }: { deployments: DeploymentInfo[] }) {
  const headingId = useId();
  const latest = latestPerEnvironment(deployments);
  return (
    <section className="pulls-section" aria-labelledby={headingId}>
      <h3 id={headingId}>Deploy status</h3>
      {latest.length === 0 ? (
        <p className="muted">GitHub has no deployments recorded for this repository.</p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <caption className="sr-only">Latest deployment per environment</caption>
            <thead>
              <tr>
                <th scope="col">Environment</th>
                <th scope="col">State</th>
                <th scope="col">When</th>
                <th scope="col">Link</th>
              </tr>
            </thead>
            <tbody>
              {latest.map((deployment) => {
                const href = safeHref(deployment.url);
                return (
                  <tr key={deployment.environment || "(none)"}>
                    <th scope="row">{deployment.environment || "(no environment)"}</th>
                    <td>
                      <span className={`state-badge ${deployBadge(deployment.state)}`}>{deployStateText(deployment.state)}</span>
                    </td>
                    <td>{whenText(deployment.createdAt)}</td>
                    <td>
                      {href ? (
                        <a href={href} target="_blank" rel="noopener noreferrer">
                          Open<span className="sr-only"> {deployment.environment}</span>
                        </a>
                      ) : (
                        <span className="muted">none</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">Deploy status is shown for information. It is never a merge gate.</p>
    </section>
  );
}

function deployBadge(state: string): string {
  if (state === "SUCCESS") return "success";
  if (state === "FAILURE" || state === "ERROR") return "failure";
  return "pending";
}
