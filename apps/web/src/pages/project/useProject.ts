import type { Project } from "@open-project/core";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../../api";
import { useLiveInvalidation } from "../../live";
import type { ArchivedState } from "./view-model";

/**
 * Reads one project through GitHub as the signed-in person and re-reads it on every live invalidation, on the
 * 120-second board poll and after a reconnect (useLiveInvalidation coalesces them). Late answers from an older
 * read are dropped, so a slow response never replaces a newer one.
 */
export function useProject(projectId: string, archived: ArchivedState, enabled: boolean) {
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const reload = useCallback(async (): Promise<Project | null> => {
    if (!enabled) return null;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const next = await api.getProject(projectId, archived);
      if (mine !== seq.current) return null;
      setProject(next);
      setError(null);
      return next;
    } catch (err) {
      if (mine === seq.current) setError((err as Error).message);
      return null;
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [projectId, archived, enabled]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useLiveInvalidation({ kind: "project", projectId }, () => {
    void reload();
  });

  return { project, error, loading, reload };
}
