import { useEffect, useMemo, useRef, useState, type SelectHTMLAttributes } from "react";
import { ChoiceCommitter } from "./choice-commit";

export interface CommitSelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "value" | "defaultValue" | "onChange"> {
  /** The value GitHub has now. */
  value: string;
  /** Writes the chosen value. It should settle once the page has re-read. */
  onCommit: (value: string) => Promise<unknown>;
}

// Keys that step through a closed select's options, each firing change on Windows and Linux.
const STEP_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

/**
 * A native select that writes its choice without sending a write per arrow press (ChoiceCommitter). A
 * pointer pick writes at once; arrowing through options waits for a pause, Enter or blur, and only the last
 * option is sent. The select shows the chosen option until the write settles, and it is never disabled by
 * its own write, so keyboard focus stays on it.
 */
export function CommitSelect({ value, onCommit, onKeyDown, onBlur, children, ...rest }: CommitSelectProps) {
  const [shown, setShown] = useState<string | null>(null);
  const latest = useRef({ value, onCommit });
  latest.current = { value, onCommit };
  const stepping = useRef(false);
  const committer = useMemo(
    () =>
      new ChoiceCommitter({
        current: () => latest.current.value,
        commit: (next) => latest.current.onCommit(next),
        onIdle: () => setShown(null),
      }),
    [],
  );
  useEffect(() => () => committer.dispose(), [committer]);

  return (
    <select
      {...rest}
      value={shown ?? value}
      onKeyDown={(event) => {
        // Typing a letter also jumps between options, so it counts as a step.
        stepping.current = STEP_KEYS.has(event.key) || event.key.length === 1;
        if (event.key === "Enter") committer.flush();
        onKeyDown?.(event);
      }}
      onChange={(event) => {
        const next = event.target.value;
        setShown(next);
        if (stepping.current) committer.stage(next);
        else committer.commit(next);
        stepping.current = false;
      }}
      onBlur={(event) => {
        committer.flush();
        onBlur?.(event);
      }}
    >
      {children}
    </select>
  );
}
