import type { Project } from "@open-project/core";
import { useEffect, useId, useState } from "react";
import { DEFAULT_VIEW, NONE, activeFilterCount, filterChoices, groupChoices, hasFilters, selectFields, type ArchivedState, type ViewState } from "./view-model";

export interface FilterBarProps {
  project: Project;
  state: ViewState;
  /** Shown only on the board; the table has its own column sort. */
  showGrouping: boolean;
  onChange: (next: ViewState) => void;
}

const TEXT_DELAY_MS = 300;

/**
 * Filters for the board and the table: text, assignee, label, status and each single-select field, plus
 * grouping and the archive state (a server argument). Every change is written to the URL by the page.
 * On a narrow screen only the search shows until "Filters" is pressed (project.css hides the rest), so the
 * board starts near the top of a phone. The button says how many filters are set.
 */
export function FilterBar({ project, state, showGrouping, onChange }: FilterBarProps) {
  const ids = {
    text: useId(),
    assignee: useId(),
    label: useId(),
    status: useId(),
    group: useId(),
    archived: useId(),
  };
  const fieldBase = useId();
  const [text, setText] = useState(state.text);
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const active = activeFilterCount(state);
  const choices = filterChoices(project);
  const fields = selectFields(project);

  // The URL can change from outside (back and forward); keep the box in step with it.
  useEffect(() => setText(state.text), [state.text]);

  useEffect(() => {
    if (text === state.text) return;
    const timer = setTimeout(() => onChange({ ...state, text }), TEXT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const set = (patch: Partial<ViewState>) => onChange({ ...state, ...patch });
  const setField = (fieldId: string, optionId: string) => {
    const next = { ...state.fields };
    if (optionId) next[fieldId] = optionId;
    else delete next[fieldId];
    set({ fields: next });
  };

  return (
    <form className={`pj-filters${expanded ? " expanded" : ""}`} role="search" aria-label="Filter items" onSubmit={(event) => {
      event.preventDefault();
      onChange({ ...state, text });
    }}>
      <div className="pj-filter pj-filter-text">
        <label htmlFor={ids.text} className="field-label">
          Search
        </label>
        <div className="pj-filter-search-row">
          <input id={ids.text} type="search" value={text} maxLength={200} placeholder="Title, repository, label…" onChange={(event) => setText(event.target.value)} />
          <button type="button" className="button pj-filters-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded((open) => !open)}>
            {active > 0 ? `Filters (${active})` : "Filters"}
          </button>
        </div>
      </div>
      <div className="pj-filter-panel" id={panelId}>

      <div className="pj-filter">
        <label htmlFor={ids.assignee} className="field-label">
          Assignee
        </label>
        <select id={ids.assignee} value={state.assignee ?? ""} onChange={(event) => set({ assignee: event.target.value || null })}>
          <option value="">Anyone</option>
          <option value={NONE}>No one</option>
          {state.assignee && state.assignee !== NONE && !choices.assignees.includes(state.assignee) && <option value={state.assignee}>@{state.assignee}</option>}
          {choices.assignees.map((login) => (
            <option key={login} value={login}>
              @{login}
            </option>
          ))}
        </select>
      </div>

      <div className="pj-filter">
        <label htmlFor={ids.label} className="field-label">
          Label
        </label>
        <select id={ids.label} value={state.label ?? ""} onChange={(event) => set({ label: event.target.value || null })}>
          <option value="">Any label</option>
          <option value={NONE}>No labels</option>
          {state.label && state.label !== NONE && !choices.labels.includes(state.label) && <option value={state.label}>{state.label}</option>}
          {choices.labels.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>

      {project.status && (
        <div className="pj-filter">
          <label htmlFor={ids.status} className="field-label">
            Status
          </label>
          <select id={ids.status} value={state.status ?? ""} onChange={(event) => set({ status: event.target.value || null })}>
            <option value="">Any status</option>
            <option value={NONE}>No status</option>
            {project.status.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {fields.map((f) => (
        <div className="pj-filter" key={f.id}>
          <label htmlFor={`${fieldBase}-${f.id}`} className="field-label">
            {f.name}
          </label>
          <select id={`${fieldBase}-${f.id}`} value={state.fields[f.id] ?? ""} onChange={(event) => setField(f.id, event.target.value)}>
            <option value="">Any {f.name}</option>
            <option value={NONE}>No {f.name}</option>
            {(f.options ?? []).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </div>
      ))}

      {showGrouping && (
        <div className="pj-filter">
          <label htmlFor={ids.group} className="field-label">
            Group by
          </label>
          <select id={ids.group} value={state.group} onChange={(event) => set({ group: event.target.value })}>
            {groupChoices(project).map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="pj-filter">
        <label htmlFor={ids.archived} className="field-label">
          Archived items
        </label>
        <select id={ids.archived} value={state.archived} onChange={(event) => set({ archived: event.target.value as ArchivedState })}>
          <option value="exclude">Hide archived</option>
          <option value="include">Show archived too</option>
          <option value="only">Only archived</option>
        </select>
      </div>

      </div>

      {hasFilters(state) && (
        <div className="pj-filter pj-filter-reset">
          <button
            type="button"
            className="button"
            onClick={() => {
              setText("");
              onChange({ ...DEFAULT_VIEW, group: state.group, archived: state.archived, sort: state.sort });
            }}
          >
            Clear filters
          </button>
        </div>
      )}
    </form>
  );
}
