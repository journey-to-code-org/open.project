import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import * as api from "../../api";
import { ApiError } from "../../api/client";
import type { ColumnLimitView } from "../../api/projects";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LiveRegion } from "../../components/LiveRegion";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import { formatRoute, type Route } from "../../router";
import { AddItems } from "./AddItems";
import { Board } from "./Board";
import { FilterBar } from "./FilterBar";
import { ItemDialog } from "./ItemDialog";
import type { FocusRequest, ProjectOps } from "./ops";
import { ProjectSettings } from "./ProjectSettings";
import { PromoteDialog } from "./PromoteDialog";
import { TableView } from "./TableView";
import { useProject } from "./useProject";
import { filterItems, formatViewState, itemTitle, parseViewState, projectIsPublic, projectWriteWarning, withViewState, type ViewState } from "./view-model";
import "./project.css";

// Sprint and Analytics (with their charts) load when first opened.
const Sprint = lazy(() => import("../planning/Sprint").then((m) => ({ default: m.Sprint })));
const Analytics = lazy(() => import("../planning/Analytics").then((m) => ({ default: m.Analytics })));

export type ProjectView = Extract<Route, { name: "project" }>["view"];

const VIEWS: { view: ProjectView; label: string }[] = [
  { view: "board", label: "Board" },
  { view: "table", label: "Table" },
  { view: "sprint", label: "Sprint" },
  { view: "analytics", label: "Analytics" },
  { view: "settings", label: "Settings" },
];

type DialogState = { kind: "item" | "promote" | "remove"; itemId: string } | null;

export interface ProjectWorkspaceProps {
  projectId: string;
  owner: string;
  number: number;
  view: ProjectView;
}

/**
 * Everything under one project: the view tabs, the board and table with their URL filters, settings, and the
 * planning views. Mount it with key={projectId} so switching projects never shows the old project's data.
 */
export function ProjectWorkspace({ projectId, owner, number, view }: ProjectWorkspaceProps) {
  const [state, setStateRaw] = useState<ViewState>(() => parseViewState(location.hash));
  const needsProject = view === "board" || view === "table" || view === "settings";
  const { project, error: loadError, reload } = useProject(projectId, view === "settings" ? "exclude" : state.archived, needsProject);
  const [status, setStatus] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [pendingTitles, setPendingTitles] = useState<Record<string, string>>({});
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const focusRequest = useRef<FocusRequest | null>(null);
  const [limits, setLimits] = useState<ColumnLimitView[]>([]);

  // Column limits for the board. A failure leaves the board without limits rather than stopping it.
  useEffect(() => {
    if (view !== "board") return;
    let alive = true;
    api.columnLimits(projectId).then(
      (r) => alive && setLimits(r.limits),
      () => alive && setLimits([]),
    );
    return () => {
      alive = false;
    };
  }, [projectId, view]);
  const regionRef = useRef<HTMLDivElement>(null);

  // Filters live in the URL. Back and forward change the hash, so read it again then.
  useEffect(() => {
    const onHash = () => setStateRaw(parseViewState(location.hash));
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  const setState = useCallback((next: ViewState) => {
    setStateRaw(next);
    // replaceState does not fire hashchange, so the app keeps its route and focus stays in the filter bar.
    history.replaceState(history.state, "", withViewState(location.hash, next));
  }, []);

  const run = useCallback<ProjectOps["run"]>(
    async (done, write, focus) => {
      try {
        await write();
        setAlert(null);
        setStatus(done);
        if (focus) focusRequest.current = focus;
        await reload();
        return null;
      } catch (err) {
        const conflict = err instanceof ApiError && err.status === 409;
        const message = conflict ? `${(err as Error).message} The project was read again.` : (err as Error).message || "Something went wrong.";
        setAlert(message);
        if (conflict) void reload();
        return message;
      }
    },
    [reload],
  );

  const ops: ProjectOps = { run, openItem: (itemId) => setDialog({ kind: "item", itemId }) };

  // After a write, focus returns to the card (or the control) that started it, wherever it now sits.
  useEffect(() => {
    const request = focusRequest.current;
    if (!request || !project || dialog) return;
    focusRequest.current = null;
    requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(request.itemId)}"]`);
      const control = request.control ? card?.querySelector<HTMLElement>(`[data-control="${request.control}"]:not(:disabled)`) : null;
      // A Zubra element (the card's actions menu) is not focusable itself: its button is.
      const target = control && !control.matches("button, select, input, a, textarea") ? control.querySelector<HTMLElement>("button:not(:disabled)") : control;
      (target ?? card ?? regionRef.current)?.focus();
    });
  }, [project, dialog]);

  const projectPublic = project ? projectWriteWarning(projectIsPublic(project)).warn : false;
  const dialogItem = dialog && project ? (project.items.find((i) => i.id === dialog.itemId) ?? null) : null;
  const query = formatViewState(state);

  return (
    <div className="pj-workspace" ref={regionRef} tabIndex={-1}>
      <nav aria-label="Project views" className="pj-tabs">
        <ul>
          {VIEWS.map((v) => (
            <li key={v.view}>
              <a
                className="nav-link"
                aria-current={v.view === view ? "page" : undefined}
                href={`${formatRoute({ name: "project", owner, number, view: v.view })}${v.view === "board" || v.view === "table" ? query : ""}`}
              >
                {v.label}
              </a>
            </li>
          ))}
        </ul>
        {project && (
          <a className="pj-github-link" href={project.url} target="_blank" rel="noopener noreferrer">
            View on GitHub
          </a>
        )}
      </nav>

      <LiveRegion message={status} />
      <LiveRegion message={alert} tone="alert" />
      {alert && (
        <p className="error pj-alert">
          {alert}{" "}
          <button type="button" className="link" onClick={() => setAlert(null)}>
            Dismiss
          </button>
        </p>
      )}

      {(view === "sprint" || view === "analytics") && (
        <Suspense fallback={<p className="muted">Loading…</p>}>
          {view === "sprint" ? <Sprint projectId={projectId} /> : <Analytics projectId={projectId} />}
        </Suspense>
      )}

      {needsProject && !project && (loadError ? <p className="error" role="alert">{loadError}</p> : <p className="muted">Loading project…</p>)}
      {needsProject && project && loadError && (
        <p className="banner warn" role="status">
          The last refresh failed ({loadError}). What you see may be out of date.
        </p>
      )}

      {project && project.closed && view !== "settings" && <p className="banner warn">This project is closed. You can reopen it in Settings.</p>}
      {project && projectPublic && view !== "settings" && <VisibilityWarning visibility="PUBLIC" repository={project.title} action="Everything on this board" />}

      {project && (view === "board" || view === "table") && (
        <>
          <FilterBar project={project} state={state} showGrouping={view === "board"} onChange={setState} />
          <AddItems project={project} projectPublic={projectPublic} ops={ops} drafts={view === "table"} />
          {view === "board" ? (
            <Board project={project} items={filterItems(project, state)} group={state.group} ops={ops} pendingTitles={pendingTitles} projectPublic={projectPublic} limits={limits} />
          ) : (
            <TableView project={project} items={filterItems(project, state)} sort={state.sort} onSort={(sort) => setState({ ...state, sort })} ops={ops} />
          )}
        </>
      )}

      {project && view === "settings" && <ProjectSettings project={project} ops={ops} />}

      {project && (
        <>
          <ItemDialog
            project={project}
            item={dialog?.kind === "item" ? dialogItem : null}
            owner={owner}
            projectPublic={projectPublic}
            ops={ops}
            onClose={() => setDialog((d) => (d?.kind === "item" ? null : d))}
            onPromote={(itemId) => setDialog({ kind: "promote", itemId })}
            onRemove={(itemId) => setDialog({ kind: "remove", itemId })}
            onTitlePending={(itemId, title) =>
              setPendingTitles((all) => {
                const next = { ...all };
                if (title === null) delete next[itemId];
                else next[itemId] = title;
                return next;
              })
            }
          />
          <PromoteDialog
            open={dialog?.kind === "promote" && dialogItem?.content.type === "DRAFT_ISSUE"}
            owner={owner}
            draft={dialogItem?.content.type === "DRAFT_ISSUE" ? { title: dialogItem.content.title, body: dialogItem.content.body } : { title: "", body: "" }}
            onPromote={(repo, visibilityConfirm) =>
              dialogItem ? run(`Promoted "${itemTitle(dialogItem)}" to an issue in ${repo}`, () => api.promote(project.id, dialogItem.id, repo, visibilityConfirm), { itemId: dialogItem.id }) : Promise.resolve("The draft is gone.")
            }
            onClose={() => setDialog((d) => (d?.kind === "promote" ? null : d))}
          />
          <ConfirmDialog
            open={dialog?.kind === "remove" && dialogItem !== null}
            title="Remove from this project?"
            description={
              dialogItem?.content.type === "DRAFT_ISSUE"
                ? `The draft "${itemTitle(dialogItem)}" is deleted. Drafts live only in the project, so its text is gone.`
                : `"${dialogItem ? itemTitle(dialogItem) : ""}" is removed from the board, with its field values here. The issue or pull request itself stays in its repository.`
            }
            confirmLabel="Remove"
            tone="danger"
            busy={removeBusy}
            error={removeError}
            onCancel={() => {
              setDialog((d) => (d?.kind === "remove" ? null : d));
              setRemoveError(null);
            }}
            onConfirm={async () => {
              if (!dialogItem) return;
              setRemoveBusy(true);
              const failed = await run(`Removed "${itemTitle(dialogItem)}" from the project`, () => api.deleteItem(project.id, dialogItem.id));
              setRemoveBusy(false);
              setRemoveError(failed);
              if (failed === null) {
                setDialog(null);
                regionRef.current?.focus();
              }
            }}
          />
        </>
      )}
    </div>
  );
}
