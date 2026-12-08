import type { ProjectSummary } from "@open-project/core";
import { useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../api";
import { formatRoute, parseRoute } from "../router";
import { setupSteps } from "./settings/setup-steps";

/** Home (no owner) and the owner page, which lists an owner's projects and can create one. */
export function Home({ owner }: { owner: string | null }) {
  if (owner === null) return <HomeIntro />;
  return <OwnerPage owner={owner} />;
}

function HomeIntro() {
  return (
    <section className="home">
      <h1>open.project</h1>
      <p className="lede">Plan GitHub Projects boards from one place. Every change reads and writes GitHub as you.</p>
      <SetupNudge />
      <div className="home-forms">
        <OpenOwnerForm />
        <OpenRepoForm />
      </div>
    </section>
  );
}

/** "Finish setting up: 2 of 5 done", linking to Your settings, until every step is done. Silent if the check fails. */
export function SetupNudge() {
  const [left, setLeft] = useState<{ done: number; total: number } | null>(null);
  useEffect(() => {
    let alive = true;
    const standalone = typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches;
    api.setupStatus().then(
      (s) => {
        if (!alive) return;
        const steps = setupSteps(s, standalone);
        const done = steps.filter((x) => x.done).length;
        setLeft(done < steps.length ? { done, total: steps.length } : null);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);
  if (!left) return null;
  return (
    <p className="banner setup-nudge">
      Finish setting up open.project: {left.done} of {left.total} done. <a href={formatRoute({ name: "settings" })}>Continue in Your settings</a>
    </p>
  );
}

function OwnerPage({ owner }: { owner: string }) {
  const [state, setState] = useState<{ projects: ProjectSummary[]; installed: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setState(null);
    setError(null);
    api.listProjects(owner).then(
      (result) => {
        if (alive) setState(result);
      },
      (err: Error) => {
        if (alive) setError(err.message);
      },
    );
    return () => {
      alive = false;
    };
  }, [owner]);

  return (
    <section className="home">
      <h1>
        Projects for <span className="owner-name">{owner}</span>
      </h1>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {state && !state.installed && (
        <p className="banner warn">
          open.project isn't installed on <b>{owner}</b>. You can still work here, but nothing will update live until it is.
        </p>
      )}
      {state && (
        <>
          <ul className="projects">
            {state.projects.map((project) => (
              <li key={project.id}>
                <a className="card project-link" href={formatRoute({ name: "project", owner, number: project.number, view: "board" })}>
                  <b>{project.title}</b> <span className="muted">#{project.number}</span>
                  {project.closed && <span className="pill">closed</span>}
                </a>
              </li>
            ))}
          </ul>
          {state.projects.length === 0 && <p className="muted">{owner} has no projects yet. Create one to start planning with drafts.</p>}
          <CreateProject owner={owner} />
        </>
      )}
      <div className="home-forms">
        <OpenRepoForm defaultOwner={owner} />
      </div>
    </section>
  );
}

function CreateProject({ owner }: { owner: string }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("open.project");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();

  if (!open) {
    return (
      <button type="button" className="button primary create-project-toggle" onClick={() => setOpen(true)}>
        New project
      </button>
    );
  }

  return (
    <form
      className="create-project"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !title.trim()) return;
        setBusy(true);
        setError(null);
        try {
          const project = await api.createProject(owner, title.trim());
          location.hash = formatRoute({ name: "project", owner, number: project.number, view: "board" });
        } catch (err) {
          setError((err as Error).message);
          setBusy(false);
        }
      }}
    >
      <label htmlFor={titleId} className="field-label">
        Project title
      </label>
      <div className="inline-form">
        <input id={titleId} value={title} onChange={(event) => setTitle(event.target.value)} maxLength={256} autoFocus />
        <button type="submit" className="button primary" disabled={busy || !title.trim()}>
          {busy ? "Creating…" : "Create"}
        </button>
        <button type="button" className="button" onClick={() => setOpen(false)} disabled={busy}>
          Cancel
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** Opens an owner page. The owner is checked with the same parser the router uses. */
function OpenOwnerForm() {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  return (
    <form
      className="open-form"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        const owner = value.trim();
        const route = parseRoute(`#/orgs/${encodeURIComponent(owner)}`);
        if (route.name !== "owner") {
          setError("Enter a GitHub organization or user name.");
          return;
        }
        setError(null);
        location.hash = formatRoute(route);
      }}
    >
      <label htmlFor={id} className="field-label">
        GitHub organization or user
      </label>
      <div className="inline-form">
        <input id={id} value={value} onChange={(event) => setValue(event.target.value)} placeholder="journey-to-code-org" autoFocus />
        <button type="submit" className="button primary">
          Open
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** Opens a repository page from "owner/name". */
function OpenRepoForm({ defaultOwner = "" }: { defaultOwner?: string }) {
  const [value, setValue] = useState(defaultOwner ? `${defaultOwner}/` : "");
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  return (
    <form
      className="open-form"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        const parts = value.trim().split("/");
        const route =
          parts.length === 2
            ? parseRoute(`#/repos/${encodeURIComponent(parts[0] ?? "")}/${encodeURIComponent(parts[1] ?? "")}`)
            : null;
        if (route?.name !== "repo") {
          setError("Enter a repository as owner/name.");
          return;
        }
        setError(null);
        location.hash = formatRoute(route);
      }}
    >
      <label htmlFor={id} className="field-label">
        Repository (owner/name)
      </label>
      <div className="inline-form">
        <input id={id} value={value} onChange={(event) => setValue(event.target.value)} placeholder="potomac-solutions/potomac-hq" />
        <button type="submit" className="button">
          Open
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
