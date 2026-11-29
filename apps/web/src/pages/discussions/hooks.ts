import type { RepoInfo } from "@open-project/core";
import { useEffect, useState } from "react";
import * as api from "../../api";
import { errorText } from "./view-model";

/**
 * The repository as GitHub reports it to the viewer. Visibility stays null until it loads, so
 * VisibilityWarning keeps every public confirm disabled until then (section 5.0).
 */
export function useRepoInfo(owner: string, repo: string): { repo: RepoInfo | null; error: string | null } {
  const [state, setState] = useState<{ repo: RepoInfo | null; error: string | null }>({ repo: null, error: null });

  useEffect(() => {
    let alive = true;
    setState({ repo: null, error: null });
    // Through a promise, so a synchronous throw from the api module becomes an error state, not a crash.
    Promise.resolve()
      .then(() => api.getRepo(owner, repo))
      .then(
      (info) => {
        if (alive) setState({ repo: info, error: null });
      },
      (err: unknown) => {
        if (alive) setState({ repo: null, error: errorText(err) });
      },
    );
    return () => {
      alive = false;
    };
  }, [owner, repo]);

  return state;
}
