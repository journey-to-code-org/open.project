import type { ProjectSummary } from "@open-project/core";
import { useEffect, useState } from "react";
import { api } from "./api";
import { Board } from "./Board";

type Route = { owner: string | null; projectId: string | null };

function readRoute(): Route {
  // #/<owner>/<projectNodeId>
  const [owner, projectId] = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  return { owner: owner || null, projectId: projectId || null };
}

function go(route: Route) {
  location.hash = route.owner ? `/${encodeURIComponent(route.owner)}${route.projectId ? `/${encodeURIComponent(route.projectId)}` : ""}` : "";
}

export function App() {
  const [me, setMe] = useState<{ login: string | null } | null | "anon">(null);
  const [route, setRoute] = useState<Route>(readRoute);
  const banner = new URLSearchParams(location.search).get("linked");

  useEffect(() => {
    api.me().then(setMe, () => setMe("anon"));
    const onHash = () => setRoute(readRoute());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  if (me === null) return <main className="center">Loading…</main>;
  if (me === "anon") {
    return (
      <main className="center hero">
        <h1>open.project</h1>
        <p>Manage GitHub Projects, discussions and pull requests from here, GitHub, or Discord, all on the same GitHub data.</p>
        <a className="button primary" href="/auth/github/login">
          Sign in with GitHub
        </a>
      </main>
    );
  }

  return (
    <div className="shell">
      <header>
        <a href="#" className="brand">
          open.project
        </a>
        {route.owner && <span className="crumb">/ {route.owner}</span>}
        <span className="spacer" />
        <span className="muted">@{me.login}</span>
        <button
          className="link"
          onClick={async () => {
            await api.logout();
            location.href = "/";
          }}
        >
          Sign out
        </button>
      </header>
      {banner === "discord" && <div className="banner ok">Discord account linked. Head back to Discord and you're set.</div>}
      {banner === "expired" && <div className="banner warn">That Discord link expired. Run /link again.</div>}
      {route.owner && route.projectId ? (
        <Board projectId={route.projectId} />
      ) : (
        <ProjectPicker owner={route.owner} onPick={(owner, projectId) => go({ owner, projectId })} />
      )}
    </div>
  );
}

function ProjectPicker({ owner, onPick }: { owner: string | null; onPick: (owner: string, projectId: string | null) => void }) {
  const [input, setInput] = useState(owner ?? "");
  const [state, setState] = useState<{ projects: ProjectSummary[]; installed: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!owner) return;
    setState(null);
    setError(null);
    api.projects(owner).then(setState, (e: Error) => setError(e.message));
  }, [owner]);

  return (
    <main className="picker">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim()) onPick(input.trim(), null);
        }}
      >
        <label>
          GitHub organization or user
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="journey-to-code-org" autoFocus />
        </label>
        <button className="button primary">Open</button>
      </form>
      {error && <p className="error">{error}</p>}
      {state && !state.installed && (
        <p className="banner warn">
          open.project isn't installed on <b>{owner}</b>. You can still work here, but nothing will update live until it is.
        </p>
      )}
      {state && (
        <ul className="projects">
          {state.projects.length === 0 && <li className="muted">No projects you can see.</li>}
          {state.projects.map((p) => (
            <li key={p.id}>
              <button className="card" onClick={() => onPick(owner!, p.id)}>
                <b>{p.title}</b> <span className="muted">#{p.number}</span>
                {p.closed && <span className="pill">closed</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
