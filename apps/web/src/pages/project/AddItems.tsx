import type { Project } from "@open-project/core";
import { useId, useRef, useState } from "react";
import * as api from "../../api";
import { VisibilityWarning } from "../../components/VisibilityWarning";
import type { ProjectOps } from "./ops";
import { parseItemRef } from "./view-model";

/**
 * Adds a draft, or an existing issue or pull request by "owner/name#number". Focus goes back to the field
 * after an add, so several items can be added in a row. The board adds drafts from each column, so there
 * (drafts false) only "Add an existing issue or pull request" is shown, folded until it's opened.
 */
export function AddItems({ project, projectPublic, ops, drafts = true }: { project: Project; projectPublic: boolean; ops: ProjectOps; drafts?: boolean }) {
  if (!drafts) {
    return (
      <details className="pj-add-existing">
        <summary>Add an existing issue or pull request</summary>
        <AddExisting project={project} ops={ops} />
      </details>
    );
  }
  return (
    <div className="pj-add">
      <NewDraft project={project} projectPublic={projectPublic} ops={ops} />
      <AddExisting project={project} ops={ops} />
    </div>
  );
}

function NewDraft({ project, projectPublic, ops }: { project: Project; projectPublic: boolean; ops: ProjectOps }) {
  const titleId = useId();
  const bodyId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="pj-add-form"
      aria-label="Add a draft"
      onSubmit={async (event) => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!trimmed || busy) return;
        setBusy(true);
        const failed = await ops.run(`Draft "${trimmed}" added`, () => api.createDraft(project.id, trimmed, body, projectPublic ? "PUBLIC" : undefined));
        setBusy(false);
        if (failed === null) {
          setTitle("");
          setBody("");
        }
        refocus(input);
      }}
    >
      {projectPublic && <VisibilityWarning visibility="PUBLIC" repository={project.title} action="A new draft" />}
      <label htmlFor={titleId} className="field-label">
        New draft
      </label>
      <div className="inline-form">
        <input ref={input} id={titleId} value={title} maxLength={256} disabled={busy} placeholder="Draft title" onChange={(event) => setTitle(event.target.value)} />
        <button type="submit" className="button primary" disabled={busy || !title.trim()}>
          {busy ? "Adding…" : "Add draft"}
        </button>
      </div>
      <details className="pj-details">
        <summary>Add a body</summary>
        <label htmlFor={bodyId} className="field-label">
          Draft body
        </label>
        <textarea id={bodyId} rows={3} value={body} maxLength={65536} disabled={busy} onChange={(event) => setBody(event.target.value)} />
      </details>
    </form>
  );
}

function AddExisting({ project, ops }: { project: Project; ops: ProjectOps }) {
  const refId = useId();
  const kindId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [ref, setRef] = useState("");
  const [kind, setKind] = useState<"issue" | "pull">("issue");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <form
      className="pj-add-form"
      aria-label="Add an existing issue or pull request"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        const parsed = parseItemRef(ref);
        if (!parsed) {
          setError("Write it as owner/name#number, for example octo-org/app#12.");
          input.current?.focus();
          return;
        }
        setBusy(true);
        setError(null);
        try {
          // The content node id comes from GitHub, read as the signed-in person.
          const content = kind === "issue" ? await api.getIssue(parsed.owner, parsed.repo, parsed.number) : await api.getPull(parsed.owner, parsed.repo, parsed.number);
          const failed = await ops.run(`Added ${parsed.owner}/${parsed.repo}#${parsed.number}`, () => api.addItem(project.id, content.id));
          if (failed === null) setRef("");
          else setError(failed);
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
          refocus(input);
        }
      }}
    >
      <label htmlFor={refId} className="field-label">
        Add an existing issue or pull request
      </label>
      <div className="inline-form">
        <label htmlFor={kindId} className="sr-only">
          Kind
        </label>
        <select id={kindId} value={kind} disabled={busy} onChange={(event) => setKind(event.target.value as "issue" | "pull")}>
          <option value="issue">Issue</option>
          <option value="pull">Pull request</option>
        </select>
        <input
          ref={input}
          id={refId}
          value={ref}
          disabled={busy}
          placeholder="owner/name#number"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          onChange={(event) => setRef(event.target.value)}
        />
        <button type="submit" className="button" disabled={busy || !ref.trim()}>
          {busy ? "Adding…" : "Add"}
        </button>
      </div>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** Focus after the busy state clears, since a disabled field cannot take focus. */
function refocus(input: { current: HTMLInputElement | null }) {
  setTimeout(() => input.current?.focus(), 0);
}
