import type { ProjectSummary, RepoInfo } from "@open-project/core";
import { useEffect, useId, useState, type FormEvent } from "react";
import * as api from "../api";
import type { SetupStatus } from "../api/setup";
import { readRecent } from "../recent";
import { formatRoute, parseRoute } from "../router";
import { setupSteps } from "./settings/setup-steps";

/** Home (no owner) and the owner page, which lists an owner's projects and can create one. */
export function Home({ owner }: { owner: string | null }) {
  if (owner === null) return <HomeIntro />;
  return <OwnerPage owner={owner} />;
}

function HomeIntro() {
  // One read of the setup status feeds both the nudge and the list of accounts. A failure leaves the forms.
  const [setup, setSetup] = useState<SetupStatus | null | "failed">(null);
  const [places] = useState(() => readRecent().places);
  useEffect(() => {
    let alive = true;
    api.setupStatus().then(
      (s) => alive && setSetup(s),
      () => alive && setSetup("failed"),
    );
    return () => {
      alive = false;
    };
  }, []);
  const accounts = setup && setup !== "failed" ? setup.accounts : [];
  // With accounts or recent places to click, typing a name is the fallback, so it folds away.
  const hasShortcuts = accounts.length > 0 || places.length > 0;

  return (
    <section className="home">
      <h1>open.project</h1>
      <p className="lede">Plan GitHub Projects boards from one place. Every change reads and writes GitHub as you.</p>
      {setup && setup !== "failed" && <SetupNudge status={setup} />}
      {places.length > 0 && (
        <section aria-labelledby="home-recent">
          <h2 id="home-recent">Pick up where you left off</h2>
          <ul className="projects">
            {places.map((place) => (
              <li key={place.kind === "project" ? `p:${place.owner}/${place.number}` : `r:${place.owner}/${place.repo}`}>
                {place.kind === "project" ? (
                  <a className="card project-link" href={formatRoute({ name: "project", owner: place.owner, number: place.number, view: "board" })}>
                    <b>
                      {place.owner} board #{place.number}
                    </b>{" "}
                    <span className="pill">Board</span>
                  </a>
                ) : (
                  <a className="card project-link" href={formatRoute({ name: "repo", owner: place.owner, repo: place.repo, tab: "overview" })}>
                    <b>
                      {place.owner}/{place.repo}
                    </b>{" "}
                    <span className="pill">Repository</span>
                  </a>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {accounts.length > 0 && (
        <section aria-labelledby="home-accounts">
          <h2 id="home-accounts">Your accounts</h2>
          <ul className="projects">
            {accounts.map((account) => (
              <li key={account.login}>
                <a className="card project-link" href={formatRoute({ name: "owner", owner: account.login })}>
                  <b>{account.login}</b> <span className="muted">{account.kind === "organization" ? "Organization" : "Your account"}</span>{" "}
                  {!account.installed && <span className="pill">App not installed</span>}
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {hasShortcuts ? (
        <details className="home-other">
          <summary>Open another organization, user or repository</summary>
          <div className="home-forms">
            <OpenOwnerForm />
            <OpenRepoForm />
          </div>
        </details>
      ) : (
        setup !== null && (
          <div className="home-forms">
            <OpenOwnerForm autoFocus />
            <OpenRepoForm />
          </div>
        )
      )}
    </section>
  );
}

/**
 * "Finish setting up: 2 of 5 done", linking to Your settings, until every step is done. Given a status it shows
 * at once; without one it reads the status itself, and stays silent if that fails.
 */
export function SetupNudge({ status }: { status?: SetupStatus }) {
  const [loaded, setLoaded] = useState<SetupStatus | null>(status ?? null);
  useEffect(() => {
    if (status) return;
    let alive = true;
    api.setupStatus().then(
      (s) => alive && setLoaded(s),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [status]);
  const current = status ?? loaded;
  if (!current) return null;
  const standalone = typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches;
  const steps = setupSteps(current, standalone);
  const done = steps.filter((x) => x.done).length;
  if (done >= steps.length) return null;
  return (
    <p className="banner setup-nudge">
      Finish setting up open.project: {done} of {steps.length} done. <a href={formatRoute({ name: "settings" })}>Continue in Your settings</a>
    </p>
  );
}

function OwnerPage({ owner }: { owner: string }) {
  const [state, setState] = useState<{ projects: ProjectSummary[]; installed: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Repositories load on their own: the projects list never waits for them, and a failure leaves the form below.
  const [repos, setRepos] = useState<RepoInfo[] | null>(null);

  useEffect(() => {
    let alive = true;
    setRepos(null);
    api.listRepos(owner).then(
      (result) => alive && setRepos(result.repos),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [owner]);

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
        <span className="owner-name">{owner}</span>
      </h1>
      <h2>Projects</h2>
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
                  <b>{project.title}</b> <span className="muted">#{project.number}</span>{" "}
                  {project.closed && <span className="pill">Closed</span>}
                </a>
              </li>
            ))}
          </ul>
          {state.projects.length === 0 && <p className="muted">{owner} has no projects yet. Create one to start planning with drafts.</p>}
          <CreateProject owner={owner} />
        </>
      )}
      <h2>Repositories</h2>
      {repos && repos.length > 0 && (
        <ul className="projects">
          {repos.map((r) => (
            <li key={r.id}>
              <a className="card project-link" href={formatRoute({ name: "repo", owner: r.owner, repo: r.name, tab: "overview" })}>
                <b>{r.name}</b> <span className="pill">{r.visibility === "PUBLIC" ? "Public" : r.visibility === "INTERNAL" ? "Internal" : "Private"}</span>{" "}
                {r.archived && <span className="pill">Archived</span>}
              </a>
            </li>
          ))}
        </ul>
      )}
      {repos && repos.length === 0 && <p className="muted">No repositories of {owner} are visible to you here.</p>}
      {repos && repos.length >= 100 && <p className="muted small">The first 100 repositories are listed. Open any other by name.</p>}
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
function OpenOwnerForm({ autoFocus = false }: { autoFocus?: boolean }) {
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
        <input id={id} value={value} onChange={(event) => setValue(event.target.value)} placeholder="journey-to-code-org" autoFocus={autoFocus} />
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
        <input id={id} value={value} onChange={(event) => setValue(event.target.value)} placeholder="owner/name" />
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
