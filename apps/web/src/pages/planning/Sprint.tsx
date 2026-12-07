import type { Project, ProjectItem } from "@open-project/core";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { clearField, getProject, setField } from "../../api/projects";
import { Dialog } from "../../components/Dialog";
import { LiveRegion } from "../../components/LiveRegion";
import { useLiveInvalidation } from "../../live";
import ProgressRing from "../../zubra/progress-ring.zb";
import { IterationSetup } from "./IterationSetup";
import {
  cardTitle,
  estimateOf,
  formatRange,
  iterationFields,
  laneFinished,
  laneIdFor,
  laneTotals,
  moveAction,
  numberFields,
  pickField,
  requestSequence,
  sprintLanes,
  staleIterationTitle,
  todayYmd,
  type SprintLane,
} from "./view-model";
import "./planning.css";

type Announcement = { message: string; tone: "status" | "alert" } | null;

/**
 * Sprint view: one lane per iteration of the chosen iteration field, plus unscheduled. Each lane shows its
 * item count and, when an estimate (number) field is chosen, the estimate total. Moving an item writes the
 * iteration on GitHub as the signed-in person (setFieldValue with iterationId), or clears it.
 * Mounted by ProjectPage for the "sprint" view.
 */
export function Sprint({ projectId }: { projectId: string }) {
  const [project, setProject] = useState<Project | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [wantedIteration, setWantedIteration] = useState<string | null>(null);
  const [estimateFieldId, setEstimateFieldId] = useState<string>("");
  const [showCompleted, setShowCompleted] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [busyItem, setBusyItem] = useState<string | null>(null);
  const [announce, setAnnounce] = useState<Announcement>(null);
  const focusAfterLoad = useRef<string | null>(null);
  const reads = useRef(requestSequence());
  const ids = useId();

  // Only the newest read is applied, so a slower older read never overwrites a newer board.
  const load = useCallback(() => {
    const read = reads.current.next();
    getProject(projectId).then(
      (p) => {
        if (!read.isLatest()) return;
        setProject(p);
        setLoadError(null);
      },
      (err: Error) => {
        if (read.isLatest()) setLoadError(err.message || "The project could not be read.");
      },
    );
  }, [projectId]);

  useEffect(() => {
    setProject(null);
    load();
  }, [load]);

  useLiveInvalidation({ kind: "project", projectId }, load);

  const iterFields = useMemo(() => (project ? iterationFields(project) : []), [project]);
  const numFields = useMemo(() => (project ? numberFields(project) : []), [project]);
  const iterationFieldId = pickField(iterFields, wantedIteration);
  const estimateId = numFields.some((f) => f.id === estimateFieldId) ? estimateFieldId : null;
  const today = todayYmd();

  const lanes = useMemo(
    () => (project && iterationFieldId ? sprintLanes(project, { iterationFieldId, estimateFieldId: estimateId, today }) : []),
    [project, iterationFieldId, estimateId, today],
  );
  const known = useMemo(() => new Set(lanes.flatMap((l) => (l.bucket.iterationId ? [l.bucket.iterationId] : []))), [lanes]);
  const shown = lanes.filter((l) => showCompleted || !l.bucket.completed || l.bucket.iterationId === null);
  const hiddenCount = lanes.length - shown.length;
  const totals = laneTotals(lanes);

  // After a move the card is in another lane: put focus back on it so keyboard users keep their place.
  useEffect(() => {
    const target = focusAfterLoad.current;
    if (!target) return;
    const el = document.getElementById(`${ids}-card-${target}`);
    if (el) {
      focusAfterLoad.current = null;
      el.focus();
    }
  });

  async function move(item: ProjectItem, to: string | null) {
    if (!project || !iterationFieldId) return;
    const from = laneIdFor(item, iterationFieldId, known);
    const action = moveAction(from, to);
    if (action.kind === "none") return;
    const title = cardTitle(item);
    const toTitle = lanes.find((l) => l.bucket.iterationId === to)?.bucket.title ?? "No iteration";
    setBusyItem(item.id);
    setAnnounce(null);
    try {
      if (action.kind === "set") await setField(project.id, item.id, iterationFieldId, { iterationId: action.iterationId });
      else await clearField(project.id, item.id, iterationFieldId);
      focusAfterLoad.current = item.id;
      setAnnounce({ message: `Moved ${title} to ${toTitle}.`, tone: "status" });
      load();
    } catch (err) {
      setAnnounce({ message: `Could not move ${title}: ${(err as Error).message || "GitHub refused the change."}`, tone: "alert" });
    } finally {
      setBusyItem(null);
    }
  }

  if (loadError && !project) {
    return (
      <section className="planning" aria-labelledby={`${ids}-h`}>
        <h2 id={`${ids}-h`}>Sprint</h2>
        <p className="error">{loadError}</p>
        <button type="button" className="button" onClick={load}>
          Try again
        </button>
        <LiveRegion message={loadError} tone="alert" />
      </section>
    );
  }
  if (!project) {
    return (
      <section className="planning" aria-labelledby={`${ids}-h`} aria-busy="true">
        <h2 id={`${ids}-h`}>Sprint</h2>
        <p className="muted">Loading the board…</p>
      </section>
    );
  }

  const created = (fieldId: string) => {
    setSetupOpen(false);
    setWantedIteration(fieldId);
    setAnnounce({ message: "Iteration field created.", tone: "status" });
    load();
  };

  return (
    <section className="planning" aria-labelledby={`${ids}-h`}>
      <div className="planning-head">
        <h2 id={`${ids}-h`}>Sprint</h2>
        {iterFields.length > 0 && (
          <button type="button" className="button" onClick={() => setSetupOpen(true)}>
            New iteration field
          </button>
        )}
      </div>
      {loadError && <p className="error">Showing the last copy read: {loadError}</p>}

      {iterFields.length === 0 ? (
        <div className="planning-empty">
          <p>This project has no iteration field yet. Create one to plan work in iterations.</p>
          <IterationSetup projectId={project.id} onCreated={(f) => created(f.id)} />
        </div>
      ) : (
        <>
          <div className="planning-controls">
            <div className="planning-field">
              <label htmlFor={`${ids}-iter`}>Iteration field</label>
              <select id={`${ids}-iter`} value={iterationFieldId ?? ""} onChange={(e) => setWantedIteration(e.target.value)}>
                {iterFields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="planning-field">
              <label htmlFor={`${ids}-est`}>Estimate field</label>
              <select id={`${ids}-est`} value={estimateId ?? ""} onChange={(e) => setEstimateFieldId(e.target.value)}>
                <option value="">None</option>
                {numFields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
            <label className="planning-check">
              <input type="checkbox" checked={showCompleted} onChange={(e) => setShowCompleted(e.target.checked)} />
              Show completed iterations
            </label>
          </div>
          <p className="muted small planning-summary">
            {totals.items} item{totals.items === 1 ? "" : "s"}
            {totals.estimate !== null ? `, estimate total ${totals.estimate}` : ""}
            {hiddenCount > 0 ? `. ${hiddenCount} completed iteration${hiddenCount === 1 ? " is" : "s are"} hidden.` : "."}
          </p>

          <div className="sprint-lanes">
            {shown.map((lane) => (
              <Lane
                key={lane.key}
                lane={lane}
                lanes={lanes}
                ids={ids}
                iterationFieldId={iterationFieldId!}
                estimateFieldId={estimateId}
                known={known}
                busyItem={busyItem}
                onMove={move}
              />
            ))}
          </div>
        </>
      )}

      <Dialog open={setupOpen} title="New iteration field" onClose={() => setSetupOpen(false)}>
        <IterationSetup projectId={project.id} onCreated={(f) => created(f.id)} onCancel={() => setSetupOpen(false)} />
      </Dialog>
      <LiveRegion message={announce?.message ?? null} tone={announce?.tone ?? "status"} />
      {announce?.tone === "alert" && <p className="error">{announce.message}</p>}
    </section>
  );
}

function Lane({
  lane,
  lanes,
  ids,
  iterationFieldId,
  estimateFieldId,
  known,
  busyItem,
  onMove,
}: {
  lane: SprintLane;
  lanes: SprintLane[];
  ids: string;
  iterationFieldId: string;
  estimateFieldId: string | null;
  known: Set<string>;
  busyItem: string | null;
  onMove: (item: ProjectItem, to: string | null) => void;
}) {
  const b = lane.bucket;
  const headingId = `${ids}-lane-${lane.key}`;
  const finished = laneFinished(lane.items);
  return (
    <section className={`sprint-lane${lane.current ? " current" : ""}${b.completed ? " completed" : ""}`} aria-labelledby={headingId}>
      <header className="sprint-lane-head">
        <div className="sprint-lane-text">
          <h3 id={headingId}>
            {b.title}
            {lane.current && <span className="sprint-badge">Current</span>}
            {b.completed && <span className="sprint-badge muted-badge">Completed</span>}
          </h3>
          {b.iterationId && <p className="muted small">{formatRange(b.startDate, lane.lastDay)}</p>}
          <p className="small">
            {b.items} item{b.items === 1 ? "" : "s"}
            {b.estimateTotal !== null && <> · estimate {b.estimateTotal}</>}
            {b.iterationId && lane.items.length > 0 && <> · {finished} finished</>}
          </p>
        </div>
        {b.iterationId && lane.items.length > 0 && (
          <ProgressRing className="sprint-progress" value={finished} max={lane.items.length} label={`${b.title} finished`} aria-hidden="true">
            <span>
              {finished}/{lane.items.length}
            </span>
          </ProgressRing>
        )}
      </header>
      {lane.items.length === 0 ? (
        <p className="muted small sprint-lane-empty">No items.</p>
      ) : (
        <ul className="sprint-cards">
          {lane.items.map((item) => (
            <Card
              key={item.id}
              item={item}
              lane={lane}
              lanes={lanes}
              ids={ids}
              iterationFieldId={iterationFieldId}
              estimateFieldId={estimateFieldId}
              known={known}
              busy={busyItem === item.id}
              onMove={onMove}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function Card({
  item,
  lane,
  lanes,
  ids,
  iterationFieldId,
  estimateFieldId,
  known,
  busy,
  onMove,
}: {
  item: ProjectItem;
  lane: SprintLane;
  lanes: SprintLane[];
  ids: string;
  iterationFieldId: string;
  estimateFieldId: string | null;
  known: Set<string>;
  busy: boolean;
  onMove: (item: ProjectItem, to: string | null) => void;
}) {
  const current = lane.bucket.iterationId ?? "";
  const [target, setTarget] = useState(current);
  useEffect(() => setTarget(current), [current]);
  const c = item.content;
  const title = cardTitle(item);
  const estimate = estimateOf(item, estimateFieldId);
  const stale = staleIterationTitle(item, iterationFieldId, known);
  const selectId = `${ids}-move-${item.id}`;
  const redacted = c.type === "REDACTED";

  return (
    <li className="sprint-card" id={`${ids}-card-${item.id}`} tabIndex={-1} aria-busy={busy}>
      <p className="sprint-card-title">
        {c.type === "ISSUE" || c.type === "PULL_REQUEST" ? (
          <a href={c.url} target="_blank" rel="noopener noreferrer">
            {title}
          </a>
        ) : (
          title
        )}
      </p>
      <p className="muted small">
        {c.type === "ISSUE" || c.type === "PULL_REQUEST" ? `${c.repository}#${c.number}` : c.type === "DRAFT_ISSUE" ? "Draft" : "You cannot read this item"}
        {item.status && ` · ${item.status.name}`}
        {estimate !== null && ` · estimate ${estimate}`}
        {stale && ` · was in ${stale}`}
      </p>
      {!redacted && (
        <form
          className="sprint-move"
          onSubmit={(e) => {
            e.preventDefault();
            onMove(item, target === "" ? null : target);
          }}
        >
          <label htmlFor={selectId} className="sr-only">
            Iteration for {title}
          </label>
          <select id={selectId} value={target} onChange={(e) => setTarget(e.target.value)} disabled={busy}>
            {lanes.map((l) => (
              <option key={l.key} value={l.bucket.iterationId ?? ""}>
                {l.bucket.title}
                {l.bucket.completed ? " (completed)" : ""}
              </option>
            ))}
          </select>
          <button type="submit" className="button" disabled={busy || target === current}>
            {busy ? "Moving…" : "Move"}
          </button>
        </form>
      )}
    </li>
  );
}
