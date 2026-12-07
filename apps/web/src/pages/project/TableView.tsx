import type { Project, ProjectItem } from "@open-project/core";
import { useId } from "react";
import { LabelChip } from "../../components/LabelChip";
import type { ProjectOps } from "./ops";
import { editableFields, itemTitle, labelsOf, nextSort, sortItems, valueOf, type ViewState } from "./view-model";

export interface TableViewProps {
  project: Project;
  /** Filtered items, in project order. */
  items: ProjectItem[];
  sort: ViewState["sort"];
  onSort: (sort: ViewState["sort"]) => void;
  ops: ProjectOps;
}

/**
 * Every item with sortable columns and the board's filters. Header buttons cycle ascending, descending and
 * off, and aria-sort tells screen readers the current order. The table scrolls inside its own region, so the
 * page never scrolls sideways.
 */
export function TableView({ project, items, sort, onSort, ops }: TableViewProps) {
  const captionId = useId();
  const fields = editableFields(project);
  const rows = sortItems(project, items, sort);
  const columns: { key: string; label: string }[] = [
    { key: "title", label: "Title" },
    { key: "type", label: "Type" },
    { key: "repository", label: "Repository" },
    ...(project.status ? [{ key: "status", label: "Status" }] : []),
    { key: "assignees", label: "Assignees" },
    { key: "labels", label: "Labels" },
    { key: "milestone", label: "Milestone" },
    ...fields.map((f) => ({ key: `field:${f.id}`, label: f.name })),
  ];

  return (
    <div className="pj-table-wrap" role="region" aria-labelledby={captionId} tabIndex={0}>
      <table className="pj-table">
        <caption id={captionId}>
          {rows.length} {rows.length === 1 ? "item" : "items"}
          {sort ? `, sorted by ${columns.find((c) => c.key === sort.key)?.label ?? "a column"} ${sort.dir === "asc" ? "ascending" : "descending"}` : ""}
        </caption>
        <thead>
          <tr>
            {columns.map((c) => {
              const active = sort?.key === c.key ? sort.dir : null;
              return (
                <th key={c.key} scope="col" aria-sort={active === "asc" ? "ascending" : active === "desc" ? "descending" : "none"}>
                  <button type="button" className="pj-sort" onClick={() => onSort(nextSort(sort, c.key))}>
                    {c.label}
                    <span aria-hidden="true">{active === "asc" ? " ▲" : active === "desc" ? " ▼" : ""}</span>
                  </button>
                </th>
              );
            })}
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const c = item.content;
            const linked = c.type === "ISSUE" || c.type === "PULL_REQUEST";
            return (
              <tr key={item.id} data-item-id={item.id} tabIndex={-1}>
                <th scope="row" className="pj-table-title">
                  {linked ? (
                    <a href={c.url} target="_blank" rel="noopener noreferrer">
                      {c.title}
                    </a>
                  ) : (
                    <span className={c.type === "REDACTED" ? "muted" : undefined}>{itemTitle(item)}</span>
                  )}
                  {item.isArchived && <span className="pill">Archived</span>}
                </th>
                <td className="pj-nowrap">{c.type === "DRAFT_ISSUE" ? "Draft" : c.type === "ISSUE" ? "Issue" : c.type === "PULL_REQUEST" ? "Pull request" : ""}</td>
                <td className="pj-nowrap">{linked ? <span title={`${c.repository}#${c.number}`}>{shortRef(c.repository, c.number)}</span> : ""}</td>
                {project.status && <td className="pj-nowrap">{item.status?.name ?? ""}</td>}
                <td>{item.assignees.map((a) => `@${a.login}`).join(", ")}</td>
                <td>
                  <span className="pj-labels-inline">
                    {labelsOf(item).map((l) => (
                      <LabelChip key={l.id} name={l.name} color={l.color} />
                    ))}
                  </span>
                </td>
                <td>{linked ? (c.milestone?.title ?? "") : ""}</td>
                {fields.map((f) => (
                  <td key={f.id} className="pj-nowrap">{valueOf(item, f.id)?.display ?? ""}</td>
                ))}
                <td className="pj-table-actions">
                  <button type="button" className="button pj-quiet" data-control="edit" aria-label={`Edit ${itemTitle(item)}`} onClick={() => ops.openItem(item.id)}>
                    Edit
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 && <p className="muted pj-empty">No items match these filters.</p>}
    </div>
  );
}

/** "open.project#41" for "journey-to-code-org/open.project": the owner is the project's on nearly every row (the full name is the tooltip). */
function shortRef(repository: string, number: number): string {
  const slash = repository.indexOf("/");
  return `${slash >= 0 ? repository.slice(slash + 1) : repository}#${number}`;
}
