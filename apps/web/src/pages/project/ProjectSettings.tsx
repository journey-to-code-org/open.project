import { formatRoute } from "../../router";
import type { NewFieldInput, Project, ProjectField } from "@open-project/core";
import { useId, useState } from "react";
import * as api from "../../api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Automations } from "./Automations";
import { ChatChannels } from "./ChatChannels";
import type { ProjectOps } from "./ops";
import { TrackerLinks } from "./TrackerLinks";
import { FieldListEditor } from "./FieldListEditor";
import { listEditing } from "./field-lists";
import { fieldAdmin } from "./view-model";
import { ColumnLimits } from "./ColumnLimits";

const OPTION_COLORS = ["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"] as const;
const TYPE_NAME: Record<string, string> = {
  TEXT: "Text",
  NUMBER: "Number",
  DATE: "Date",
  SINGLE_SELECT: "Single select",
  MULTI_SELECT: "Multi select",
  ITERATION: "Iteration",
};

/** Project settings: rename, close and reopen (updateProject), field administration, automations and chat channels. */
const SECTIONS = [
  ["general", "Project"],
  ["fields", "Fields"],
  ["limits", "Column limits"],
  ["automations", "Automations"],
  ["chat", "Chat channels"],
  ["tickets", "Linked tickets"],
] as const;

/** Moves to a section of this page. The app's addresses are hashes, so an in-page #anchor cannot be used. */
function jumpTo(key: string) {
  const target = document.getElementById(`pj-section-${key}`);
  if (!target) return;
  target.scrollIntoView({ block: "start" });
  target.focus({ preventScroll: true });
}

/** Project settings: rename, close and reopen (updateProject), field administration, automations and chat channels. */
export function ProjectSettings({ project, ops }: { project: Project; ops: ProjectOps }) {
  const panels = {
    general: <General project={project} ops={ops} />,
    fields: <Fields project={project} ops={ops} />,
    limits: <ColumnLimits project={project} />,
    automations: <Automations project={project} />,
    chat: <ChatChannels project={project} />,
    tickets: <TrackerLinks owner={project.owner} number={project.number} />,
  };
  return (
    <div className="pj-settings-layout">
      <nav className="pj-settings-nav" aria-label="Settings sections">
        <ul>
          {SECTIONS.map(([key, label]) => (
            <li key={key}>
              <button type="button" className="link" onClick={() => jumpTo(key)}>
                {label}
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="pj-settings">
        {SECTIONS.map(([key]) => (
          <div key={key} id={`pj-section-${key}`} tabIndex={-1} className="pj-settings-section">
            {panels[key]}
          </div>
        ))}
        <p className="muted pj-settings-own">
          Your own notifications and your Slack, Teams, Jira and Linear account links are in <a href={formatRoute({ name: "settings" })}>Your settings</a>.
        </p>
      </div>
    </div>
  );
}

function General({ project, ops }: { project: Project; ops: ProjectOps }) {
  const titleId = useId();
  const [title, setTitle] = useState(project.title);
  const [confirmClose, setConfirmClose] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);

  return (
    <section className="pj-panel" aria-labelledby="pj-general">
      <h2 id="pj-general">Project</h2>
      <form
        className="pj-form"
        onSubmit={async (event) => {
          event.preventDefault();
          const next = title.trim();
          if (!next || next === project.title || busy) return;
          setBusy(true);
          const failed = await ops.run(`Project renamed to ${next}`, () => api.updateProject(project.id, { title: next }));
          setBusy(false);
          // A failed rename keeps the typed name so it can be retried; Discard puts the saved name back.
          setRenameError(failed);
        }}
      >
        <label htmlFor={titleId} className="field-label">
          Name
        </label>
        <div className="inline-form">
          <input id={titleId} value={title} maxLength={256} disabled={busy} onChange={(event) => setTitle(event.target.value)} />
          <button type="submit" className="button primary" disabled={busy || !title.trim() || title.trim() === project.title}>
            Rename
          </button>
          {title !== project.title && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                setTitle(project.title);
                setRenameError(null);
              }}
            >
              Discard
            </button>
          )}
        </div>
        {renameError && (
          <p className="error small" role="alert">
            The project was not renamed ({renameError}).
          </p>
        )}
      </form>
      <p>
        This project is <b>{project.closed ? "closed" : "open"}</b>.{" "}
        {project.closed ? "Reopening makes it an open project again." : "Closing it keeps every item; GitHub lists it with the closed projects."}
      </p>
      {project.closed ? (
        <button type="button" className="button" onClick={() => void ops.run("Project reopened", () => api.updateProject(project.id, { closed: false }))}>
          Reopen project
        </button>
      ) : (
        <button type="button" className="button" onClick={() => setConfirmClose(true)}>
          Close project…
        </button>
      )}
      <ConfirmDialog
        open={confirmClose}
        title="Close this project?"
        description={`"${project.title}" is closed on GitHub for everyone. You can reopen it here or on GitHub.`}
        confirmLabel="Close project"
        busy={busy}
        error={error}
        onCancel={() => {
          setConfirmClose(false);
          setError(null);
        }}
        onConfirm={async () => {
          setBusy(true);
          const failed = await ops.run("Project closed", () => api.updateProject(project.id, { closed: true }));
          setBusy(false);
          setError(failed);
          if (failed === null) setConfirmClose(false);
        }}
      />
    </section>
  );
}

function Fields({ project, ops }: { project: Project; ops: ProjectOps }) {
  const [deleting, setDeleting] = useState<ProjectField | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <section className="pj-panel" aria-labelledby="pj-fields">
      <h2 id="pj-fields">Fields</h2>
      <p className="muted">
        Custom fields can be renamed or deleted, and their options or iterations edited. Status drives the board columns, so it keeps its name, but its options
        (the columns) can be edited. Built-in fields such as Assignees, Labels and Milestone belong to GitHub and are not changed here.
      </p>
      <ul className="pj-field-list">
        {project.fields.map((field) => (
          <FieldRow key={field.id} field={field} project={project} ops={ops} onDelete={() => setDeleting(field)} />
        ))}
      </ul>
      <NewField project={project} ops={ops} />
      <ConfirmDialog
        open={deleting !== null}
        title="Delete this field?"
        description={
          deleting ? (
            <>
              The field <b>{deleting.name}</b> and its value on every item are deleted on GitHub. This cannot be undone.
            </>
          ) : (
            ""
          )
        }
        confirmLabel="Delete field"
        tone="danger"
        requireText={deleting?.name}
        busy={busy}
        error={error}
        onCancel={() => {
          setDeleting(null);
          setError(null);
        }}
        onConfirm={async () => {
          if (!deleting) return;
          setBusy(true);
          const failed = await ops.run(`Field ${deleting.name} deleted`, () => api.deleteField(project.id, deleting.id));
          setBusy(false);
          setError(failed);
          if (failed === null) setDeleting(null);
        }}
      />
    </section>
  );
}

function FieldRow({ field, project, ops, onDelete }: { field: ProjectField; project: Project; ops: ProjectOps; onDelete: () => void }) {
  const nameId = useId();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(field.name);
  const [busy, setBusy] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const admin = fieldAdmin(field, project);
  const list = listEditing(field, project);
  const typeName = TYPE_NAME[field.dataType] ?? "Built-in";

  return (
    <li className="pj-field-row">
      {editing ? (
        <form
          className="inline-form"
          onSubmit={async (event) => {
            event.preventDefault();
            const next = name.trim();
            if (!next || busy) return;
            if (next === field.name) {
              setEditing(false);
              return;
            }
            setBusy(true);
            const failed = await ops.run(`Field renamed to ${next}`, () => api.renameField(project.id, field.id, next));
            setBusy(false);
            if (failed === null) setEditing(false);
          }}
        >
          <label htmlFor={nameId} className="sr-only">
            New name for {field.name}
          </label>
          <input id={nameId} value={name} maxLength={50} disabled={busy} autoFocus onChange={(event) => setName(event.target.value)} />
          <button type="submit" className="button primary" disabled={busy || !name.trim()}>
            Save
          </button>
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() => {
              setName(field.name);
              setEditing(false);
            }}
          >
            Cancel
          </button>
        </form>
      ) : (
        <>
          <span>
            <b>{field.name}</b> <span className="muted small">{typeName}</span>
            {admin.reason && <span className="muted small"> · {admin.reason}</span>}
          </span>
          {(admin.rename || admin.remove || list) && (
            <span className="pj-field-row-actions">
              {list && (
                <button type="button" className="button" aria-expanded={listOpen} aria-label={`Edit ${list} of ${field.name}`} onClick={() => setListOpen((v) => !v)}>
                  {list === "options" ? "Options" : "Iterations"}
                </button>
              )}
              {admin.rename && (
                <button type="button" className="button" aria-label={`Rename ${field.name}`} onClick={() => setEditing(true)}>
                  Rename
                </button>
              )}
              {admin.remove && (
                <button type="button" className="button danger" aria-label={`Delete ${field.name}`} onClick={onDelete}>
                  Delete…
                </button>
              )}
            </span>
          )}
          {list && listOpen && <FieldListEditor field={field} project={project} ops={ops} kind={list} onClose={() => setListOpen(false)} />}
        </>
      )}
    </li>
  );
}

type NewType = NewFieldInput["dataType"];

/** Creates a field. Iteration fields are generated on the server from a start date, a length and a count. */
function NewField({ project, ops }: { project: Project; ops: ProjectOps }) {
  const ids = { name: useId(), type: useId(), start: useId(), days: useId(), count: useId() };
  const [name, setName] = useState("");
  const [type, setType] = useState<NewType>("TEXT");
  const [options, setOptions] = useState<{ name: string; color: string }[]>([{ name: "", color: "GRAY" }]);
  const [startDate, setStartDate] = useState("");
  const [days, setDays] = useState("14");
  const [count, setCount] = useState("6");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const select = type === "SINGLE_SELECT" || type === "MULTI_SELECT";

  const build = (): NewFieldInput | string => {
    const n = name.trim();
    if (!n) return "Give the field a name.";
    if (n.length > 50) return "A field name has at most 50 characters.";
    if (select) {
      const list = options.map((o) => ({ name: o.name.trim(), color: o.color })).filter((o) => o.name);
      if (list.length === 0) return "Add at least one option.";
      return { name: n, dataType: type, options: list };
    }
    if (type === "ITERATION") {
      const d = Number(days);
      const c = Number(count);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return "Choose a start date.";
      if (!Number.isInteger(d) || d < 1 || d > 90) return "An iteration lasts 1 to 90 days.";
      if (!Number.isInteger(c) || c < 1 || c > 50) return "Create 1 to 50 iterations.";
      return { name: n, dataType: "ITERATION", startDate, durationDays: d, count: c };
    }
    return { name: n, dataType: type as "TEXT" | "NUMBER" | "DATE" };
  };

  return (
    <form
      className="pj-form"
      aria-label="New field"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        const input = build();
        if (typeof input === "string") {
          setError(input);
          return;
        }
        setBusy(true);
        setError(null);
        const failed = await ops.run(`Field ${input.name} created`, () => api.createField(project.id, input));
        setBusy(false);
        if (failed === null) {
          setName("");
          setOptions([{ name: "", color: "GRAY" }]);
        } else setError(failed);
      }}
    >
      <h3>New field</h3>
      <label htmlFor={ids.name} className="field-label">
        Name
      </label>
      <input id={ids.name} value={name} maxLength={50} disabled={busy} onChange={(event) => setName(event.target.value)} />
      <label htmlFor={ids.type} className="field-label">
        Type
      </label>
      <select id={ids.type} value={type} disabled={busy} onChange={(event) => setType(event.target.value as NewType)}>
        {(Object.keys(TYPE_NAME) as NewType[]).map((t) => (
          <option key={t} value={t}>
            {TYPE_NAME[t]}
          </option>
        ))}
      </select>

      {select && (
        <fieldset className="pj-options" disabled={busy}>
          <legend className="field-label">Options</legend>
          {options.map((o, index) => (
            <div key={index} className="inline-form">
              <label className="sr-only" htmlFor={`${ids.name}-opt-${index}`}>
                Option {index + 1} name
              </label>
              <input
                id={`${ids.name}-opt-${index}`}
                value={o.name}
                maxLength={50}
                placeholder={`Option ${index + 1}`}
                onChange={(event) => setOptions((all) => all.map((x, i) => (i === index ? { ...x, name: event.target.value } : x)))}
              />
              <label className="sr-only" htmlFor={`${ids.name}-color-${index}`}>
                Option {index + 1} colour
              </label>
              <select
                id={`${ids.name}-color-${index}`}
                value={o.color}
                onChange={(event) => setOptions((all) => all.map((x, i) => (i === index ? { ...x, color: event.target.value } : x)))}
              >
                {OPTION_COLORS.map((c) => (
                  <option key={c} value={c}>
                    {c.charAt(0) + c.slice(1).toLowerCase()}
                  </option>
                ))}
              </select>
              {options.length > 1 && (
                <button type="button" className="link" aria-label={`Remove option ${index + 1}`} onClick={() => setOptions((all) => all.filter((_, i) => i !== index))}>
                  Remove
                </button>
              )}
            </div>
          ))}
          {options.length < 50 && (
            <button type="button" className="button" onClick={() => setOptions((all) => [...all, { name: "", color: "GRAY" }])}>
              Add option
            </button>
          )}
        </fieldset>
      )}

      {type === "ITERATION" && (
        <fieldset className="pj-options" disabled={busy}>
          <legend className="field-label">Iterations</legend>
          <label htmlFor={ids.start} className="field-label">
            First iteration starts
          </label>
          <input id={ids.start} type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} />
          <label htmlFor={ids.days} className="field-label">
            Days per iteration
          </label>
          <input id={ids.days} type="number" min={1} max={90} value={days} onChange={(event) => setDays(event.target.value)} />
          <label htmlFor={ids.count} className="field-label">
            Number of iterations
          </label>
          <input id={ids.count} type="number" min={1} max={50} value={count} onChange={(event) => setCount(event.target.value)} />
        </fieldset>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div>
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Creating…" : "Create field"}
        </button>
      </div>
    </form>
  );
}
