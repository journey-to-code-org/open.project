import { toBoard, type Project, type ProjectItem } from "@open-project/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

export function Board({ projectId }: { projectId: string }) {
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const pending = useRef<number | null>(null);

  const load = useCallback(() => {
    api.project(projectId).then(
      (p) => {
        setProject(p);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, [projectId]);

  useEffect(load, [load]);

  // Live updates: the server only says "something changed"; we re-read through GitHub as ourselves.
  useEffect(() => {
    const es = new EventSource(`/api/events?projectId=${encodeURIComponent(projectId)}`);
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);
    es.onmessage = () => {
      if (pending.current) clearTimeout(pending.current);
      pending.current = window.setTimeout(load, 300); // coalesce bursts
    };
    return () => es.close();
  }, [projectId, load]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!project) return <main className="center">{error ? <p className="error">{error}</p> : "Loading board…"}</main>;
  const columns = toBoard(project);

  return (
    <main className="board-page">
      <div className="board-head">
        <h2>
          {project.title} <span className="muted">#{project.number}</span>
        </h2>
        <a href={project.url} target="_blank" rel="noreferrer" className="muted">
          View on GitHub ↗
        </a>
        <span className={`dot ${live ? "on" : ""}`} title={live ? "Live" : "Not receiving live updates"} />
      </div>
      {error && <p className="error">{error}</p>}
      <NewDraft onCreate={(title, body) => act(() => api.createDraft(project.id, title, body))} />
      <div className="board">
        {columns.map((col) => (
          <section key={col.option?.id ?? "none"} className="column">
            <h3>
              {col.option?.name ?? "No status"} <span className="muted">{col.items.length}</span>
            </h3>
            {col.items.map((item) => (
              <Card
                key={item.id}
                item={item}
                project={project}
                onStatus={(optionId) => act(() => api.setStatus(project.id, item.id, project.status!.id, optionId))}
                onPromote={(repo) => act(() => api.promote(project.id, item.id, repo))}
              />
            ))}
          </section>
        ))}
      </div>
    </main>
  );
}

function NewDraft({ onCreate }: { onCreate: (title: string, body: string) => Promise<void> }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="new-draft"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!title.trim()) return;
        setBusy(true);
        await onCreate(title, "");
        setTitle("");
        setBusy(false);
      }}
    >
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a draft issue…" disabled={busy} />
      <button className="button" disabled={busy || !title.trim()}>
        Add draft
      </button>
    </form>
  );
}

function Card({
  item,
  project,
  onStatus,
  onPromote,
}: {
  item: ProjectItem;
  project: Project;
  onStatus: (optionId: string) => void;
  onPromote: (repo: string) => void;
}) {
  const c = item.content;
  return (
    <article className="card">
      {c.type === "DRAFT_ISSUE" && (
        <>
          <span className="pill">draft</span> {c.title}
        </>
      )}
      {(c.type === "ISSUE" || c.type === "PULL_REQUEST") && (
        <>
          <span className={`pill ${c.state.toLowerCase()}`}>{c.type === "PULL_REQUEST" ? "PR" : "issue"}</span>{" "}
          <a href={c.url} target="_blank" rel="noreferrer">
            {c.title}
          </a>
          <div className="muted small">
            {c.repository}#{c.number}
          </div>
        </>
      )}
      {c.type === "REDACTED" && <span className="muted">No access to this item</span>}
      <div className="card-actions">
        {project.status && (
          <select value={item.status?.id ?? ""} onChange={(e) => e.target.value && onStatus(e.target.value)}>
            <option value="">No status</option>
            {project.status.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        )}
        {c.type === "DRAFT_ISSUE" && (
          <button
            className="link"
            onClick={() => {
              const repo = prompt("Promote to an issue in which repository? (owner/name)");
              if (repo) onPromote(repo.trim());
            }}
          >
            Promote →
          </button>
        )}
      </div>
    </article>
  );
}
