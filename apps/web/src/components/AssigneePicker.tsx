import type { Actor } from "@open-project/core";
import { useEffect, useId, useRef, useState } from "react";
import { LiveRegion } from "./LiveRegion";
import { chipFocusAfterRemove } from "./picker-focus";

export interface AssigneePickerProps {
  label: string;
  value: Actor[];
  onChange: (next: Actor[]) => void;
  search: (query: string) => Promise<Actor[]>;
  disabled?: boolean;
}

const SEARCH_DELAY_MS = 250;

/**
 * Chooses people from a search. Selected people show as removable chips. Results are buttons, so the
 * picker works with a keyboard and a screen reader without a custom listbox. Stale responses are dropped.
 * Adding a person returns focus to the search input; removing one moves it to the next chip or the input.
 */
export function AssigneePicker({ label, value, onChange, search, disabled = false }: AssigneePickerProps) {
  const inputId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Actor[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef({ value, search, seq: 0 });
  latest.current.value = value;
  latest.current.search = search;
  const inputRef = useRef<HTMLInputElement>(null);
  const chipsRef = useRef<HTMLUListElement>(null);
  // Set when a chip is removed; applied once the chip list has re-rendered without it.
  const focusChip = useRef<number | null>(null);

  useEffect(() => {
    const index = focusChip.current;
    if (index === null) return;
    focusChip.current = null;
    const chip = index >= 0 ? chipsRef.current?.querySelectorAll<HTMLButtonElement>("button")[index] : undefined;
    (chip && !chip.disabled ? chip : inputRef.current)?.focus();
  }, [value]);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === "") {
      setResults([]);
      setError(null);
      setBusy(false);
      return;
    }
    const seq = ++latest.current.seq;
    const timer = setTimeout(() => {
      setBusy(true);
      latest.current.search(trimmed).then(
        (found) => {
          if (seq !== latest.current.seq) return;
          const selected = new Set(latest.current.value.map((actor) => actor.id));
          setResults(found.filter((actor) => !selected.has(actor.id)));
          setError(null);
          setBusy(false);
        },
        (err: Error) => {
          if (seq !== latest.current.seq) return;
          setResults([]);
          setError(err.message);
          setBusy(false);
        },
      );
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const announce = error ? null : busy ? "Searching…" : query.trim() !== "" && results.length === 0 ? "No matches" : null;

  return (
    <div className="assignee-picker">
      <label htmlFor={inputId} className="field-label">
        {label}
      </label>
      {value.length > 0 && (
        <ul className="assignee-chips" aria-label="Selected people" ref={chipsRef}>
          {value.map((actor, index) => (
            <li key={actor.id}>
              <span>@{actor.login}</span>
              <button
                type="button"
                className="label-chip-remove"
                disabled={disabled}
                aria-label={`Remove @${actor.login}`}
                onClick={() => {
                  focusChip.current = chipFocusAfterRemove(index, value.length);
                  onChange(value.filter((other) => other.id !== actor.id));
                }}
              >
                <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <input
        ref={inputRef}
        id={inputId}
        type="search"
        value={query}
        disabled={disabled}
        placeholder="Search people"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setQuery(event.target.value)}
      />
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {results.length > 0 && (
        <ul className="assignee-results" aria-label="Matches">
          {results.map((actor) => (
            <li key={actor.id}>
              <button
                type="button"
                className="button"
                disabled={disabled}
                onClick={() => {
                  onChange([...value, actor]);
                  setQuery("");
                  // The result list is cleared, which unmounts this button; keep focus in the picker.
                  inputRef.current?.focus();
                }}
              >
                @{actor.login}
              </button>
            </li>
          ))}
        </ul>
      )}
      <LiveRegion message={announce} />
    </div>
  );
}
