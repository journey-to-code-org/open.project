import { useCallback, useEffect, useRef } from "react";

/**
 * Collapses a burst of calls into one call `delayMs` after the first. CI sends many check events for one
 * push, and each page re-reads GitHub once per burst instead of once per event.
 */
export function useCoalesced(fn: () => void, delayMs: number): () => void {
  const latest = useRef(fn);
  latest.current = fn;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    },
    [],
  );

  return useCallback(() => {
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      latest.current();
    }, delayMs);
  }, [delayMs]);
}
