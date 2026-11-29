import { useEffect, useState } from "react";
import type { Route } from "../../router";
import { ProjectWorkspace } from "./ProjectWorkspace";
import { resolveProject, type FoundProject } from "./resolve";

/**
 * Project page (WP-WEB-PROJECTS; the sprint and analytics views are WP-WEB-PLANNING's and mount inside it).
 * Resolves owner and number to the project node id through GitHub as the signed-in person, renders the one h1,
 * then the workspace keyed by the node id, so switching projects remounts everything. The h1 is the same
 * element while loading, on error and once loaded, so the focus the shell puts on it survives loading.
 */
export function ProjectPage({ route, onResolved }: { route: Extract<Route, { name: "project" }>; onResolved?: (projectId: string | null) => void }) {
  const [found, setFound] = useState<FoundProject | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setFound(null);
    setError(null);
    onResolved?.(null);
    resolveProject(route.owner, route.number).then(
      (project) => {
        if (!alive) return;
        setFound(project);
        onResolved?.(project.id);
      },
      (err: Error) => {
        if (alive) setError(err.message);
      },
    );
    return () => {
      alive = false;
    };
  }, [route.owner, route.number]);

  return (
    <>
      <h1 className="page-title">
        {error ? (
          "Project unavailable"
        ) : found ? (
          <>
            {found.title} <span className="muted">#{found.number}</span>
            {found.closed && <span className="pill">Closed</span>}
          </>
        ) : (
          "Loading project…"
        )}
      </h1>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : found ? (
        <ProjectWorkspace key={found.id} projectId={found.id} owner={route.owner} number={route.number} view={route.view} />
      ) : null}
    </>
  );
}
